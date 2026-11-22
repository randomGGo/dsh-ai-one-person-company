/**
 * 记录生产环境的数据库路径解析（不创建、不写入用户数据库）。
 *
 * 只在 userData 尚未有数据库时打印解析路径；若已存在数据库则只报告存在性，不做任何写入。
 */
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const env = { ...process.env, AIWB_E2E: '1' };
delete env.ELECTRON_RUN_AS_NODE;
// 不设置 AIWB_DATA_ROOT / AIWB_ARCHIVE_ROOT：走真实生产默认值
delete env.AIWB_DATA_ROOT;
delete env.AIWB_ARCHIVE_ROOT;

const app = await electron.launch({ args: ['.'], cwd: repoRoot, env, timeout: 90000 });
try {
  const info = await app.evaluate(async ({ app: electronApp }) => ({
    userData: electronApp.getPath('userData'),
    appVersion: electronApp.getVersion(),
    platform: process.platform,
  }));
  const expectedDb = path.join(info.userData, 'tasks.sqlite3');
  console.log(
    JSON.stringify(
      {
        userData: info.userData,
        appVersion: info.appVersion,
        platform: info.platform,
        expectedDatabasePath: expectedDb,
        databaseExistedBeforeRun: fs.existsSync(expectedDb),
      },
      null,
      2,
    ),
  );

  const page = await app.firstWindow();
  await page.waitForSelector('.app');
  const store = await page.evaluate(() => window.aiwb.tasks.list());
  console.log(
    JSON.stringify(
      {
        resolvedDatabasePath: store.store.databasePath,
        resolvedDataRoot: store.store.dataRoot,
        schemaVersion: store.store.schemaVersion,
        journalMode: store.store.journalMode,
        taskCount: store.tasks.length,
        concurrency: store.concurrency,
      },
      null,
      2,
    ),
  );
} finally {
  await app.close();
}
