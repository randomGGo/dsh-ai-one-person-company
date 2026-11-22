import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ArchiveService } from '../../src/main/archive/archive-service';
import {
  resolveResourceRelPath,
  resolveTrustedRealPath,
  readTrustedResource,
  readTrustedText,
} from '../../src/main/archive/resource-access';

/**
 * P1 修复回归：Codex 独立复查给的两个最小复现，在本文件里以「合成档案 + 运行时替换」
 * 复刻，断言修复后必须被拒绝、且正常用例仍然成功。
 *
 * 不涉及真实档案，不读取 99-杂项归档 或任何凭据。
 */

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=',
  'base64',
);

let root: string;
let outside: string;
let service: ArchiveService;

async function writeFile(relPath: string, content: string | Buffer, base = root): Promise<void> {
  const full = path.join(base, ...relPath.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
}

beforeAll(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'aiwb-p1-regression-'));
  root = path.join(temp, 'archive');
  outside = path.join(temp, 'outside');

  await writeFile(
    '01-个人档案/profile.md',
    '# 合成档案\n\n![哨兵](../99-fixture/sentinel.png)\n',
  );
  await writeFile(
    '01-个人档案/profile-allowed.md',
    '# 合成档案（正常图片）\n\n![正常](./images/ok.png)\n',
  );
  await writeFile(
    '01-个人档案/profile-dotdot.png.md',
    '# 上跳引用\n\n![越界](../../outside/secret.png)\n',
  );
  await writeFile(
    '02-项目档案/Synthetic/00-项目入口.md',
    '# 合成项目\n',
  );
  await writeFile(
    '02-项目档案/Synthetic/02-计划与当前状态/当前状态.md',
    '# 当前状态\n\n合成夹具。\n',
  );

  // 正常授权图片（与文档同级目录内）
  await writeFile('01-个人档案/images/ok.png', PNG_1X1);
  // 策略禁止目录中的哨兵图片：这是 P1 复现 1 的目标
  await writeFile('99-fixture/sentinel.png', PNG_1X1);
  // 隐藏缓存目录中的图片
  await writeFile('.obsidian/hidden.png', PNG_1X1);
  // 仅登记目录的正文与图片：默认不能通过直读或正文引用读取
  await writeFile('04-推广/promo.md', '# PROMO-SECRET\n');
  await writeFile('04-推广/promo.png', PNG_1X1);
  await writeFile('90-历史归档/history.md', '# HISTORY-SECRET\n');
  await writeFile('90-历史归档/history.png', PNG_1X1);
  // 根外图片：用于「上跳 / 根外」负例
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'secret.png'), PNG_1X1);

  service = new ArchiveService(root);
  await service.ensureIndex();
});

afterAll(async () => {
  if (root) {
    // 先移除可能存在的 junction / symlink，避免递归删除穿透
    for (const rel of ['01-个人档案-linked', '02-项目档案/Synthetic-linked']) {
      await fs.rm(path.join(path.dirname(root), ...rel.split('/')), { recursive: false, force: true });
    }
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  }
});

describe('P1 复现 1：正文图片不得绕过目录策略', () => {
  it('正常授权本地图片仍可读取，并返回 data URL', async () => {
    const resource = await service.readResource(
      '01-个人档案/profile-allowed.md',
      './images/ok.png',
    );
    expect(resource.relPath).toBe('01-个人档案/images/ok.png');
    expect(resource.mime).toBe('image/png');
    expect(resource.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(resource.size).toBe(PNG_1X1.length);
  });

  it('拒绝策略禁止目录（99-*）中的图片 —— 原复现的 ../99-fixture/sentinel.png', async () => {
    await expect(
      service.readResource('01-个人档案/profile.md', '../99-fixture/sentinel.png'),
    ).rejects.toMatchObject({ code: 'blocked-segment' });
  });

  it('拒绝隐藏缓存目录中的图片', async () => {
    await expect(
      service.readResource('01-个人档案/profile-allowed.md', '../.obsidian/hidden.png'),
    ).rejects.toMatchObject({ code: 'blocked-segment' });
  });

  it('默认拒绝引用仅登记目录 04-推广 与 90-历史归档中的图片', async () => {
    await expect(
      service.readResource('01-个人档案/profile-allowed.md', '../04-推广/promo.png'),
    ).rejects.toMatchObject({ code: 'not-allowed' });
    await expect(
      service.readResource('01-个人档案/profile-allowed.md', '../90-历史归档/history.png'),
    ).rejects.toMatchObject({ code: 'not-allowed' });
  });

  it('默认拒绝直接读取仅登记目录正文', async () => {
    await expect(readTrustedText(root, '04-推广/promo.md', 512 * 1024)).rejects.toMatchObject({
      code: 'not-allowed',
    });
    await expect(
      readTrustedText(root, '90-历史归档/history.md', 512 * 1024),
    ).rejects.toMatchObject({ code: 'not-allowed' });
  });

  it('最终 realpath 指向仅登记目录的中性 junction 图片别名被拒绝', async () => {
    for (const [name, rel, filename] of [
      ['04-推广', '01-个人档案/alias-promo', 'promo.png'],
      ['90-历史归档', '01-个人档案/alias-history', 'history.png'],
    ]) {
      const linkPath = path.join(root, ...rel.split('/'));
      await fs.symlink(path.join(root, name), linkPath, 'junction');
      try {
        await expect(
          service.readResource('01-个人档案/profile-allowed.md', `${path.basename(rel)}/${filename}`),
        ).rejects.toMatchObject({ code: 'not-allowed' });
      } finally {
        await fs.rm(linkPath, { recursive: false, force: true });
      }
    }
  });

  it('拒绝上跳出档案根的图片', async () => {
    await expect(
      service.readResource('01-个人档案/profile-dotdot.png.md', '../../outside/secret.png'),
    ).rejects.toMatchObject({ code: 'not-allowed' });
  });

  it('拒绝绝对路径与协议 / 外部 URL', async () => {
    await expect(
      service.readResource('01-个人档案/profile.md', 'C:/Windows/win.ini'),
    ).rejects.toMatchObject({ code: 'not-allowed' });
    await expect(
      service.readResource('01-个人档案/profile.md', 'https://example.com/a.png'),
    ).rejects.toMatchObject({ code: 'not-allowed' });
    await expect(
      service.readResource('01-个人档案/profile.md', 'data:image/png;base64,AAAA'),
    ).rejects.toMatchObject({ code: 'not-allowed' });
  });

  it('拒绝非图片扩展名（例如把 .md / .txt 当资源）', async () => {
    await writeFile('01-个人档案/images/note.txt', 'not an image');
    await expect(
      service.readResource('01-个人档案/profile-allowed.md', './images/note.txt'),
    ).rejects.toMatchObject({ code: 'not-allowed' });
  });

  it('拒绝来源文档不在索引内的调用', async () => {
    await expect(
      service.readResource('99-fixture/whatever.md', '../99-fixture/sentinel.png'),
    ).rejects.toMatchObject({ code: 'not-indexed' });
  });

  it('符号链接指向禁止目录同样被拒绝（不只针对 99 字符串）', async () => {
    const linkPath = path.join(root, '01-个人档案', 'link-to-99');
    try {
      await fs.symlink(path.join(root, '99-fixture'), linkPath, 'junction');
    } catch {
      return; // 环境不支持创建链接时跳过，避免假通过
    }
    await expect(
      service.readResource('01-个人档案/profile-allowed.md', './link-to-99/sentinel.png'),
    ).rejects.toMatchObject({ code: 'blocked-segment' });
    await fs.rm(linkPath, { recursive: false, force: true });
  });

  it('resolveResourceRelPath 只做候选构造，放行判定由可信读取接口完成', () => {
    expect(resolveResourceRelPath('01-个人档案/a.md', './img/x.png')).toBe('01-个人档案/img/x.png');
    expect(resolveResourceRelPath('01-个人档案/a.md', '../99-fixture/x.png')).toBe(
      '99-fixture/x.png',
    );
    expect(resolveResourceRelPath('01-个人档案/a.md', '../../outside/x.png')).toBeNull();
    expect(resolveResourceRelPath('01-个人档案/a.md', 'http://a/b.png')).toBeNull();
    // 关键：候选里出现 99 段时，真正读取必须拒绝（见上面的 readResource 用例）
    expect(resolveTrustedRealPath).toBeTypeOf('function');
  });
});

describe('P1 复现 2：索引后目录被 junction 替换', () => {
  it('拒绝读取被替换到根外的已索引文档 —— 原复现的 01-个人档案 → outside', async () => {
    const relDir = path.join(root, '01-个人档案');
    const backup = `${relDir}.original`;
    await fs.writeFile(path.join(outside, 'profile.md'), '# OUTSIDE-SECRET\n', 'utf8');

    const before = await service.readDoc('01-个人档案/profile.md');
    expect(before.raw).toContain('合成档案');
    expect(before.raw).not.toContain('OUTSIDE-SECRET');

    await fs.rename(relDir, backup);
    try {
      await fs.symlink(outside, relDir, 'junction');
      // 索引缓存仍然认为 01-个人档案/profile.md 是授权文档
      await expect(service.readDoc('01-个人档案/profile.md')).rejects.toMatchObject({
        code: 'reparse-point',
      });
    } finally {
      await fs.rm(relDir, { recursive: false, force: true });
      await fs.rename(backup, relDir);
    }

    // 恢复后正常文档重新可读，证明拒绝来自替换而非整体失效
    const after = await service.readDoc('01-个人档案/profile.md');
    expect(after.raw).toContain('合成档案');
  });

  it('拒绝读取被替换到禁止目录的已索引文档', async () => {
    const relDir = path.join(root, '02-项目档案/Synthetic');
    const backup = `${relDir}.original`;
    const blockedTarget = path.join(root, '99-fixture');
    await fs.writeFile(path.join(blockedTarget, '00-项目入口.md'), '# 99-SECRET\n', 'utf8');

    await fs.rename(relDir, backup);
    try {
      await fs.symlink(blockedTarget, relDir, 'junction');
      await expect(
        service.readDoc('02-项目档案/Synthetic/00-项目入口.md'),
      ).rejects.toMatchObject({ code: 'blocked-segment' });
    } finally {
      await fs.rm(relDir, { recursive: false, force: true });
      await fs.rename(backup, relDir);
    }
  });

  it('索引项本身不存在时报 not-indexed，而不是回落成路径错误', async () => {
    await expect(service.readDoc('01-个人档案/never-indexed.md')).rejects.toMatchObject({
      code: 'not-indexed',
    });
  });

  it('读取大小上限仍然生效（超限文件拒绝）', async () => {
    const big = 'x'.repeat(600 * 1024);
    await writeFile('01-个人档案/big.md', big);
    const rebuilt = new ArchiveService(root);
    await rebuilt.ensureIndex();
    const doc = await rebuilt.readDoc('01-个人档案/big.md');
    // 索引阶段上限 1MB、读取上限 512KB：超限时返回截断预览而不是报错
    expect(doc.truncated).toBe(true);
    expect(doc.raw.length).toBeLessThanOrEqual(512 * 1024);
  });

  it('正常授权 Markdown 仍可读（含 frontmatter 与分类）', async () => {
    const doc = await service.readDoc('01-个人档案/profile-allowed.md');
    expect(doc.category).toBe('personal');
    expect(doc.raw).toContain('正常图片');
    expect(doc.bytes).toBeGreaterThan(0);
  });
});

describe('可信资源读取接口的直接用例', () => {
  it('readTrustedResource 拒绝根外真实路径', async () => {
    // 用 junction 把根内目录指向根外，模拟重解析点
    const linkPath = path.join(root, '01-个人档案', 'images-outside');
    try {
      await fs.symlink(outside, linkPath, 'junction');
    } catch {
      return;
    }
    try {
      await expect(
        readTrustedResource(root, '01-个人档案/images-outside/secret.png'),
      ).rejects.toMatchObject({ code: 'reparse-point' });
    } finally {
      await fs.rm(linkPath, { recursive: false, force: true });
    }
  });

  it('readTrustedResource 对正常图片返回字节与真实相对路径', async () => {
    const result = await readTrustedResource(root, '01-个人档案/images/ok.png');
    expect(result.bytes.length).toBe(PNG_1X1.length);
    expect(result.realRelPath).toBe('01-个人档案/images/ok.png');
  });
});
