import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  classifyDouyinPage,
  compareDouyinIdentity,
  createDouyinBrowserReader,
  DOUYIN_CREATOR_MANAGE_URL,
  parseDouyinAccountIdentity,
  parseDouyinAudience,
  parseDouyinWorks,
} from '../src/preview/douyin-browser.mjs';

const directories = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('read-only Douyin browser reader', () => {
  it('parses visible metrics, keeps missing fields absent, filters recent works and includes an exact older selection', () => {
    const cards = [
      { workId: 'work-a', title: '最近作品', releaseDate: '2026-11-08', text: '已发布', metricsText: '播放 1.2万\n点赞 35\n完播率 42.5%' },
      { workId: 'work-old', title: '旧作品', releaseDate: '2026-09-01', text: '已发布', metricsText: '收藏 0' },
      { workId: 'work-private', title: '私密作品', releaseDate: '2026-11-09', text: '私密', metricsText: '播放 999' },
    ];
    const result = parseDouyinWorks(cards, { now: new Date('2026-11-10T12:00:00Z'), selectedWork: { workId: 'work-old' } });
    expect(result.status).toBe('ok');
    expect(result.works).toEqual([
      { workId: 'work-old', title: '旧作品', releaseDate: '2026-09-01', visibility: 'published', metrics: { favoriteCount: '0' } },
      { workId: 'work-a', title: '最近作品', releaseDate: '2026-11-08', visibility: 'published', metrics: { playCount: '1.2万', likeCount: '35', completionRate: '42.5%' } },
    ]);
    expect(parseDouyinWorks(cards, { now: new Date('2026-11-10T12:00:00Z'), selectedWork: { title: '旧作品', releaseDate: '2026-09-01' } }).status).toBe('ok');
    expect(parseDouyinWorks(cards, { now: new Date('2026-11-10T12:00:00Z'), selectedWork: { workId: 'missing' } }).status).toBe('selected_work_not_found');
    expect(parseDouyinWorks(cards, { now: new Date('2026-11-10T12:00:00Z') }).works.some((work) => work.workId === 'work-private')).toBe(false);
    expect(parseDouyinWorks([{ title: '未知状态', releaseDate: '2026-11-09', text: '待发布', metricsText: '播放 999' }], { now: new Date('2026-11-10T12:00:00Z') }).status).toBe('layout_changed');
    const shanghaiBoundary = parseDouyinWorks([
      { workId: 'boundary', title: '边界作品', releaseDate: '2026-10-11', text: '已发布', metricsText: '' },
      { workId: 'too-old', title: '超期作品', releaseDate: '2026-10-10', text: '已发布', metricsText: '' },
    ], { now: new Date('2026-11-09T16:30:00Z') });
    expect(shanghaiBoundary.works.map((work) => work.workId)).toEqual(['boundary']);
  });

  it('uses visible publication times to select the latest three and refuses an ambiguous cutoff', () => {
    const work = (workId, time = '') => ({ workId, title: workId, releaseDate: ('2026年11月08日 ' + time).trim(),
      text: '已发布', metricsText: '播放 0' });
    const cards = [work('early', '8:35'), work('latest', '17:10'), work('noon', '12:00'), work('morning', '10:05')];
    const result = parseDouyinWorks(cards, { latestThree: true });
    expect(result.status).toBe('ok');
    expect(result.works.map(({ workId, releaseTime }) => [workId, releaseTime]))
      .toEqual([['latest', '17:10'], ['noon', '12:00'], ['morning', '10:05']]);
    expect(result.works[0].metrics).toEqual({ playCount: '0' });

    expect(parseDouyinWorks([...cards.slice(1), work('unknown')], { latestThree: true }))
      .toEqual({ status: 'publication_order_unconfirmed', works: [] });
    expect(parseDouyinWorks([...cards.slice(1), work('tied', '10:05')], { latestThree: true }))
      .toEqual({ status: 'publication_order_unconfirmed', works: [] });
    const safeMembership = parseDouyinWorks([work('unknown'), ...cards.slice(1, 3)], { latestThree: true });
    expect(safeMembership.status).toBe('ok');
    expect(safeMembership.works.map(item => item.workId)).toEqual(['unknown', 'latest', 'noon']);
    expect(safeMembership.works[0]).not.toHaveProperty('releaseTime');
  });

  it('distinguishes login, verification, changed routes, unconfirmed audience periods and account identity', () => {
    expect(classifyDouyinPage({ url: DOUYIN_CREATOR_MANAGE_URL, text: '请登录抖音', expectedPath: '/creator-micro/content/manage' })).toBe('login_required');
    expect(classifyDouyinPage({ url: DOUYIN_CREATOR_MANAGE_URL, text: '请完成安全验证', expectedPath: '/creator-micro/content/manage' })).toBe('verification_required');
    expect(classifyDouyinPage({ url: 'https://creator.douyin.com/creator-micro/other', expectedPath: '/creator-micro/content/manage' })).toBe('unknown_page');
    expect(parseDouyinWorks([], { empty: false }).status).toBe('layout_changed');
    expect(parseDouyinAudience({ text: '粉丝数据\n近7天\n统计周期：2026-11-03 至 2026-11-09\n总粉丝量 120', recent7DaysChecked: false })).toEqual({ status: 'period_unconfirmed', period: '2026-11-03 至 2026-11-09' });
    expect(parseDouyinAudience({ text: '粉丝数据\n近7天\n统计周期：2026-11-03 至 2026-11-09\n总粉丝量 120\n粉丝净增 3\n吸粉量 5', recent7DaysChecked: true })).toEqual({ status: 'ok', period: '2026-11-03 至 2026-11-09', metrics: { totalFollowers: '120', netFollowerChange: '3', followersGained: '5' } });
    expect(compareDouyinIdentity(null, null)).toBe('account_identity_unknown');
    expect(compareDouyinIdentity('account-b', 'account-a', 'account-a')).toBe('account_changed');
    expect(parseDouyinAccountIdentity('账号名称：常用昵称')).toEqual({ accountIdentity: null, accountDisplayName: '常用昵称' });
    expect(parseDouyinAccountIdentity('账号名称：常用昵称\n抖音号：stable_2026')).toEqual({ accountIdentity: 'stable_2026', accountDisplayName: '常用昵称' });
  });

  it('starts no browser until login/read and reuses its dedicated profile after the visible login window closes', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-douyin-reader-'));
    directories.push(stateDir);
    const launches = [];
    const contexts = [];
    const chromium = {
      async launchPersistentContext(profileDir, options) {
        launches.push({ profileDir, options });
        const pages = [];
        const context = {
          pages: () => pages,
          route: async () => {},
          close: async () => { context.closed = true; pages.length = 0; },
          newPage: async () => {
            const page = {
              currentUrl: 'about:blank',
              url() { return this.currentUrl; },
              goto: async (url) => { page.currentUrl = url; },
              title: async () => '',
              locator: (selector) => selector === 'body'
                ? { innerText: async () => '请登录抖音' }
                : { evaluateAll: async () => [] },
              close: async () => { pages.splice(pages.indexOf(page), 1); },
            };
            pages.push(page);
            return page;
          },
        };
        await context.newPage();
        contexts.push(context);
        return context;
      },
    };
    const reader = createDouyinBrowserReader({ stateDir, chromium });
    expect(launches).toHaveLength(0);
    expect((await reader.openLogin()).status).toBe('login_open');
    expect(launches[0].options.headless).toBe(false);
    expect(launches[0].profileDir).toBe(path.join(stateDir, 'douyin-browser-profile'));
    expect((await reader.read()).status).toBe('login_window_open');
    await contexts[0].pages()[0].close();
    expect((await reader.read()).status).toBe('login_required');
    expect(launches[1].options.headless).toBe(true);
    expect(launches[1].profileDir).toBe(launches[0].profileDir);
    await reader.close();
  });
});
