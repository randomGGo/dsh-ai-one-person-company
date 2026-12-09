import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('loads the development checks only from the requested standalone preview', async () => {
  const previewEntry = fileURLToPath(new URL('../src/preview/main.jsx', import.meta.url));
  const bundle = (await build({
    entryPoints: [previewEntry], bundle: true, write: false, platform: 'browser', format: 'iife',
    define: { 'import.meta.env.DEV': 'true', 'process.env.NODE_ENV': '"test"' }, loader: { '.css': 'empty' },
  })).outputFiles[0].text;
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    const cases = [
      { shared: false, requested: false },
      { shared: true, requested: true },
      { shared: false, requested: true },
    ];
    for (const { shared, requested } of cases) {
      const page = await browser.newPage({ serviceWorkers: 'block' });
      try {
        page.setDefaultTimeout(5000);
        const errors = [];
        const calls = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.route('**/*', (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== 'https://development-preview-fixture.test') return route.abort();
          if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<html lang="zh"><main id="root"></main></html>' });
          if (!url.pathname.startsWith('/__preview-api/')) return route.abort();
          calls.push(url.pathname);
          if (url.pathname === '/__preview-api/mode') return route.fulfill({ json: { shared } });
          if (url.pathname === '/__preview-api/getWorkspace') return route.fulfill({ json: {
            value: { cards: [], agents: [], handoffs: [] },
          } });
          if (url.pathname === '/__preview-api/getArchiveLocation') return route.fulfill({ json: { value: { root: null, bindingId: null } } });
          if (url.pathname === '/__preview-api/getOperatingPreferences') return route.fulfill({ json: { value: {} } });
          if (url.pathname === '/__preview-api/listOperatingSourceAttention') return route.fulfill({ json: { value: [] } });
          return route.abort();
        });
        const url = 'https://development-preview-fixture.test/' + (requested ? '?dev=acceptance' : '');
        await page.goto(url);
        await page.addScriptTag({ content: bundle });
        const nav = page.getByRole('navigation', { name: '工作台主导航' });
        await nav.getByRole('button', { name: /总览/ }).waitFor();
        const acceptance = nav.getByRole('button', { name: /开发验收/ });
        const offline = page.getByRole('region', { name: '合成离线模型发送演练' });
        if (requested && !shared) {
          await expect.poll(() => acceptance.getAttribute('aria-current')).toBe('page');
          await offline.waitFor();
          await page.getByRole('region', { name: '合成资料只读授权演练' }).waitFor();
          await page.getByRole('region', { name: '合成档案写回演练' }).waitFor();
          await offline.getByRole('checkbox').check();
          await offline.getByRole('button', { name: '执行离线预检（模拟 1 次）' }).click();
          await offline.getByText(/实际请求：0 次/).waitFor();
          const read = page.getByRole('region', { name: '合成资料只读授权演练' });
          await read.getByRole('checkbox').first().check();
          await read.getByRole('button', { name: /发放所选文件/ }).click();
          await read.getByRole('button', { name: '读取这个合成文件' }).click();
          await read.getByText(/显式读取回执/).waitFor();
          await read.getByRole('button', { name: '撤销本次范围' }).click();
          await read.getByRole('button', { name: /发放所选文件/ }).waitFor();
          expect(await read.getByText(/显式读取回执/).count()).toBe(0);
          const archive = page.getByRole('region', { name: '合成档案写回演练' });
          await archive.getByRole('button', { name: '生成固定合成样例' }).click();
          await archive.getByRole('button', { name: '运行合成规则审查' }).waitFor();
        } else {
          expect(await nav.getByRole('button', { name: '关系画布', exact: true }).getAttribute('aria-current')).toBe('page');
          expect(await acceptance.count()).toBe(0);
          expect(await offline.count()).toBe(0);
        }
        await nav.getByRole('button', { name: '任务', exact: true }).click();
        await page.locator('details.todo-tools > summary').press('Enter');
        await page.locator('.todo-model-trial-fold').waitFor();
        expect(await offline.count()).toBe(0);
        expect(calls).toContain('/__preview-api/getWorkspace');
        expect(calls.filter((call) => !['/__preview-api/mode', '/__preview-api/getWorkspace', '/__preview-api/getArchiveLocation',
          '/__preview-api/getOperatingPreferences', '/__preview-api/listOperatingSourceAttention'].includes(call))).toEqual([]);
        expect(errors).toEqual([]);
      } finally { await page.close(); }
    }
  } finally { await browser.close(); }
}, 35_000);
