import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { OrgConfigService, seedSampleTemplates } from '../../src/main/org/org-service';
import { SCHEMA_VERSION, TaskStore } from '../../src/main/tasks/task-store';

/**
 * M2-B1 R2 定向：改动 TaskStore 后必须复核的两条既有边界。
 *
 * - v1 → v2 迁移仍然备份并保留任务数据；
 * - future schema（如 999）仍在任何持久写入前被拒绝，库文件不变。
 *
 * 本文件只补这两条定向检查，其余 M2-A 边界由 task-durability-r1/r2 覆盖。
 */

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function journalMode(file: string): string {
  const db = new DatabaseSync(file);
  try {
    return String((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode);
  } finally {
    db.close();
  }
}

function tables(file: string): string[] {
  const db = new DatabaseSync(file);
  try {
    return (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  } finally {
    db.close();
  }
}

describe('B1-R2 定向：v1 → v2 迁移', () => {
  it('迁移后任务数据保留、有备份、并补上 R1 播种标记语义', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b1r2-migrate-'));
    try {
      const store = new TaskStore({ dataRoot: root });
      store.open();
      const task = store.create({ goal: '迁移前任务', projectName: null });
      store.claimNext();
      store.addArtifact(task.id, {
        kind: 'simulated-note',
        label: '迁移前成果',
        contentRef: '内联文本',
      });
      const before = store.get(task.id);
      const dbPath = store.databasePath;
      store.close();

      // 降级为 v1：删组织表、版本改回 1、清 marker
      const raw = new DatabaseSync(dbPath);
      raw.exec('DROP TABLE agent_skills; DROP TABLE agents; DROP TABLE positions; DROP TABLE skills;');
      raw.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
      raw.prepare("DELETE FROM meta WHERE key = 'org_sample_templates_seeded'").run();
      raw.close();

      const reopened = new TaskStore({ dataRoot: root });
      reopened.open();
      try {
        expect(reopened.info().schemaVersion).toBe(SCHEMA_VERSION);
        // 迁移不算"新建库"，因此不应自动播种
        expect(reopened.isFreshDatabase).toBe(false);
        expect(reopened.migrationBackupPath).toBeTruthy();
        expect(fs.existsSync(reopened.migrationBackupPath as string)).toBe(true);

        const after = reopened.get(task.id);
        expect(after.goal).toBe(before.goal);
        expect(after.steps.length).toBe(before.steps.length);
        expect(after.artifacts.length).toBe(before.artifacts.length);
        expect(after.artifacts[0].label).toBe('迁移前成果');

        // 迁移后播种：既有库语义 → 不插模板，只补标记
        const seeded = seedSampleTemplates(reopened.database, {
          freshDatabase: reopened.isFreshDatabase,
        });
        expect(seeded.positions).toBe(0);
        expect(seeded.skills).toBe(0);
        const org = new OrgConfigService(reopened.database, { knownProjects: async () => [] });
        expect(org.listPositions()).toHaveLength(0);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe('B1-R2 定向：future schema 拒绝不写库', () => {
  it('schema_version=999 拒绝前后 journal / SHA / 表完全不变', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwb-b1r2-future-'));
    try {
      const dbPath = path.join(root, 'tasks.sqlite3');
      const seed = new DatabaseSync(dbPath);
      seed.exec(
        "PRAGMA journal_mode=DELETE; CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT; INSERT INTO meta VALUES('schema_version','999'); CREATE TABLE preserved_marker(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO preserved_marker VALUES(1,'retain');",
      );
      seed.close();

      const before = { sha: sha256(dbPath), journal: journalMode(dbPath), tables: tables(dbPath) };
      expect(before.journal).toBe('delete');

      const bad = new TaskStore({ dataRoot: root });
      expect(() => bad.open()).toThrow();
      bad.close();

      expect(journalMode(dbPath)).toBe(before.journal);
      expect(sha256(dbPath)).toBe(before.sha);
      expect(tables(dbPath)).toEqual(before.tables);
      // 拒绝时也不得写租约
      expect(fs.existsSync(path.join(root, 'tasks.owner.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
