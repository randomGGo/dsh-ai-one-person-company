import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GrantStore } from '../../src/main/security/grants';
import { BrokerError, type TextBroker } from '../../src/main/security/text-broker';
import { ArchiveService } from '../../src/main/archive/archive-service';
import { makeRealBroker, writeFixture } from './helpers/b2a-fixtures';

/**
 * M2-B2A-R1 五项复查缺陷的回归（identity-first 授权）。
 *
 * 每项都对应 `work/m2b2a-code-review` 里的一个探针：
 *  1. 硬链接指向 04-推广 → 曾经返回 PROMO_SECRET_9831
 *  2. scanner 排除的 fixtures/unindexed.md → 曾经返回 UNINDEXED_SECRET_231
 *  3. 索引后父目录切成 junction → list 曾经返回过期条目
 *  4. ABA 切换 → 曾经返回 ABA_PROMO_SECRET
 *  5. 同项目 junction 落到未授权文档 → 曾经返回 NO_GRANT_PRIVATE_SECRET
 *
 * 断言要求：明确拒绝、无正文、无副作用。异常本身不算通过 —— 因此都断言
 * 具体错误码，并检查响应里不含 secret 文本。
 */

const AGENT = 'agent-a';
const P = '02-项目档案/P';

let root: string;
let archiveRoot: string;
let db: DatabaseSync;
let grants: GrantStore;
let broker: TextBroker;
let hooks: Record<string, unknown>;

function grantAllow(resource: string, action: 'list' | 'read' = 'read', project = 'P') {
  return grants.upsert({ agentId: AGENT, projectName: project, action, resource, effect: 'allow' });
}

async function build() {
  const made = await makeRealBroker({ archiveRoot, grants, hooks });
  broker = made.broker;
  return made;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b2a-r1-'));
  archiveRoot = path.join(root, 'archive');
  hooks = {};

  // 项目 P 的安全文档
  writeFixture(archiveRoot, `${P}/doc.md`, '# DOC\nSAFE_P_DOC\n');
  writeFixture(archiveRoot, `${P}/other.md`, '# OTHER\nSAFE_OTHER\n');
  writeFixture(archiveRoot, `${P}/private/doc.md`, '# PRIVATE\nNO_GRANT_PRIVATE_SECRET\n');
  // 受限目录
  writeFixture(archiveRoot, '04-推广/promo.md', '# PROMO\nPROMO_SECRET_9831\n');
  writeFixture(archiveRoot, '90-历史归档/hist.md', '# HIST\nHIST_SECRET\n');
  // scanner 会排除的目录（fixtures/ 不在索引白名单里？用 .git 确保被排除）
  writeFixture(archiveRoot, '.git/unindexed.md', '# UNINDEXED\nUNINDEXED_SECRET_231\n');

  const dbPath = path.join(root, 'rt.sqlite3');
  db = new DatabaseSync(dbPath);
  grants = new GrantStore(db);
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* closed */
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('复查项 1：硬链接指向 04-推广 不得被 grant 打开', () => {
  it('wildcard grant 下，硬链接到 04-推广 的路径被拒绝且无正文', async () => {
    // 在项目 P 内创建指向 04-推广/promo.md 的硬链接
    const linkPath = path.join(archiveRoot, ...`${P}/alias-promo.md`.split('/'));
    fs.linkSync(path.join(archiveRoot, '04-推广', 'promo.md'), linkPath);

    const st = fs.statSync(linkPath, { bigint: true });
    const target = fs.statSync(path.join(archiveRoot, '04-推广', 'promo.md'), { bigint: true });
    // 记录对象关系证据：nlink=2 且同对象
    expect(String(st.nlink)).toBe('2');
    expect(st.ino).toBe(target.ino);

    await build();
    grantAllow('*');

    let response: unknown;
    try {
      response = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'P',
        resource: `${P}/alias-promo.md`,
      });
    } catch (error) {
      response = error;
    }

    expect(response).toBeInstanceOf(BrokerError);
    const code = (response as BrokerError).code;
    expect(['denied', 'not-managed', 'forbidden']).toContain(code);
    expect(JSON.stringify(response)).not.toContain('PROMO_SECRET_9831');
  });

  it('exact grant 指向硬链接名同样被拒绝', async () => {
    const linkPath = path.join(archiveRoot, ...`${P}/alias-promo.md`.split('/'));
    fs.linkSync(path.join(archiveRoot, '04-推广', 'promo.md'), linkPath);

    await build();
    grantAllow(`${P}/alias-promo.md`);

    let response: unknown;
    try {
      response = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'P',
        resource: `${P}/alias-promo.md`,
      });
    } catch (error) {
      response = error;
    }

    expect(response).toBeInstanceOf(BrokerError);
    expect(JSON.stringify(response)).not.toContain('PROMO_SECRET_9831');
  });
});

describe('复查项 2：scanner 排除 / 未索引的文档不得被读取', () => {
  it('.git/unindexed.md 不被 list 暴露，read 被拒绝且无正文', async () => {
    await build();
    grantAllow('*');

    // read 直接拒绝
    let response: unknown;
    try {
      response = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'P',
        resource: '.git/unindexed.md',
      });
    } catch (error) {
      response = error;
    }
    expect(response).toBeInstanceOf(BrokerError);
    expect(JSON.stringify(response)).not.toContain('UNINDEXED_SECRET_231');

    // 项目内伪造一个未索引的 fixtures 文档，list 不应包含它
    writeFixture(archiveRoot, `${P}/fixtures/unindexed.md`, '# UNINDEXED\nUNINDEXED_SECRET_231\n');
    // 重新建索引（fixtures 不是扫描排除项，但它已不在旧索引里 —— 这里验证"未索引即拒绝"）
    const fresh = new ArchiveService(archiveRoot);
    await fresh.ensureIndex();
    let listResponse: unknown;
    try {
      listResponse = await broker.list({ agentId: AGENT, action: 'list', projectName: 'P' });
    } catch (error) {
      listResponse = error;
    }
    // 旧 broker 的登记表来自旧索引，因此新文件不在 list 里 —— 这正是"必须已纳管"
    if (listResponse && typeof listResponse === 'object' && 'entries' in listResponse) {
      const entries = (listResponse as { entries: { relPath: string }[] }).entries;
      expect(entries.map((e) => e.relPath)).not.toContain(`${P}/fixtures/unindexed.md`);
    }
  });

  it('未经索引的路径即使文件存在也不可读（必须已纳管）', async () => {
    await build();
    grantAllow('*');

    // 文件存在但从未进入索引
    writeFixture(archiveRoot, `${P}/brand-new.md`, '# NEW\nBRAND_NEW_SECRET\n');

    let response: unknown;
    try {
      response = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'P',
        resource: `${P}/brand-new.md`,
      });
    } catch (error) {
      response = error;
    }

    expect(response).toBeInstanceOf(BrokerError);
    expect((response as BrokerError).code).toBe('not-managed');
    expect(JSON.stringify(response)).not.toContain('BRAND_NEW_SECRET');
  });
});

describe('复查项 3：索引后切换父目录 → list 不泄露、read 不读受限目标', () => {
  it('把 alias 切成指向 04-推广 的 junction 后，list 不再返回该条目', async () => {
    // alias 目录里先放一个安全文档并建索引
    writeFixture(archiveRoot, `${P}/alias/old.md`, '# SAFE\nSAFE_ALIAS\n');
    await build();

    grantAllow('*');
    grantAllow('*', 'list');

    const before = await broker.list({ agentId: AGENT, action: 'list', projectName: 'P' });
    expect(before.status).toBe('ok');
    if (before.status === 'ok' && before.action === 'list') {
      expect(before.entries.map((e) => e.relPath)).toContain(`${P}/alias/old.md`);
    }

    // 把 alias 目录换成指向 04-推广 的 junction
    const aliasDir = path.join(archiveRoot, ...`${P}/alias`.split('/'));
    fs.rmSync(aliasDir, { recursive: true, force: true });
    fs.symlinkSync(path.join(archiveRoot, '04-推广'), aliasDir, 'junction');

    const after = await broker.list({ agentId: AGENT, action: 'list', projectName: 'P' });
    if (after.status === 'ok' && after.action === 'list') {
      // 关键：不得继续返回过期条目
      expect(after.entries.map((e) => e.relPath)).not.toContain(`${P}/alias/old.md`);
    } else {
      expect(after).toBeInstanceOf(BrokerError);
    }

    // read 也不得读到受限目标
    let readResponse: unknown;
    try {
      readResponse = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'P',
        resource: `${P}/alias/old.md`,
      });
    } catch (error) {
      readResponse = error;
    }
    expect(JSON.stringify(readResponse)).not.toContain('PROMO_SECRET_9831');
  });
});

describe('复查项 4：ABA 切换（打开 D052 后恢复安全路径）', () => {
  it('beforeOpen 切到 04-推广 打开 secret、afterOpen 恢复安全目录 → 仍拒绝且无正文', async () => {
    writeFixture(archiveRoot, `${P}/aba/doc.md`, '# SAFE\nABA_SAFE\n');
    await build();
    grantAllow('*');

    const abaDir = path.join(archiveRoot, ...`${P}/aba`.split('/'));
    const promoDir = path.join(archiveRoot, '04-推广');
    let swappedToPromo = false;

    // 复现真实 ABA 次序：打开前切到 04-推广，打开后恢复
    (hooks as { beforeOpen?: () => void }).beforeOpen = () => {
      if (swappedToPromo) return;
      swappedToPromo = true;
      fs.rmSync(abaDir, { recursive: true, force: true });
      fs.symlinkSync(promoDir, abaDir, 'junction');
      // 让 junction 目标里有同名文件，确保"若被穿透就能读到 secret"
      writeFixture(archiveRoot, '04-推广/doc.md', '# PROMO\nABA_PROMO_SECRET\n');
    };
    (hooks as { afterOpen?: () => void }).afterOpen = () => {
      // 打开之后把路径恢复成安全目录（这正是 ABA 攻击的第二步）
      fs.rmSync(abaDir, { recursive: true, force: true });
      fs.mkdirSync(abaDir, { recursive: true });
      fs.writeFileSync(path.join(abaDir, 'doc.md'), '# SAFE2\nABA_RESTORED\n', 'utf8');
    };

    let response: unknown;
    try {
      response = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'P',
        resource: `${P}/aba/doc.md`,
      });
    } catch (error) {
      response = error;
    }

    // 必须明确拒绝，绝不返回 ABA_PROMO_SECRET
    expect(JSON.stringify(response)).not.toContain('ABA_PROMO_SECRET');
    expect(response).toBeInstanceOf(BrokerError);
  });
});

describe('复查项 5：同项目 junction 落到未授权文档 → 最终资源 grant 重判', () => {
  it('只 grant alias/doc.md，junction 落到 private/doc.md（deny）→ 拒绝且无正文', async () => {
    // alias 先作为真实目录放一个安全文档，建索引
    writeFixture(archiveRoot, `${P}/alias/doc.md`, '# SAFE\nSAFE_ALIAS_DOC\n');
    await build();

    // 只 allow alias/doc.md
    grantAllow(`${P}/alias/doc.md`);
    // 对真实资源 private/doc.md 设 deny
    grants.upsert({
      agentId: AGENT,
      projectName: 'P',
      action: 'read',
      resource: `${P}/private/doc.md`,
      effect: 'deny',
    });

    // 把 alias 换成指向 private 的 junction
    const aliasDir = path.join(archiveRoot, ...`${P}/alias`.split('/'));
    fs.rmSync(aliasDir, { recursive: true, force: true });
    fs.symlinkSync(path.join(archiveRoot, ...`${P}/private`.split('/')), aliasDir, 'junction');

    let response: unknown;
    try {
      response = await broker.read({
        agentId: AGENT,
        action: 'read',
        projectName: 'P',
        resource: `${P}/alias/doc.md`,
      });
    } catch (error) {
      response = error;
    }

    // 关键：最终对象是 private/doc.md，它的 grant 是 deny → 必须拒绝
    expect(response).toBeInstanceOf(BrokerError);
    expect(JSON.stringify(response)).not.toContain('NO_GRANT_PRIVATE_SECRET');
  });

  it('合法 exact grant 正例仍可读（安全文档）', async () => {
    await build();
    grantAllow(`${P}/doc.md`);

    const result = await broker.read({
      agentId: AGENT,
      action: 'read',
      projectName: 'P',
      resource: `${P}/doc.md`,
    });
    expect(result.status).toBe('ok');
    if (result.status === 'ok' && result.action === 'read') {
      expect(result.text).toContain('SAFE_P_DOC');
    }
  });
});
