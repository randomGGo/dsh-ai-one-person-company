function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

export function migrateHandoffCardNullable(db) {
  const card = db.prepare("PRAGMA table_info('workbench_handoffs')").all().find((column) => column.name === 'card_id');
  if (!card || card.notnull !== 1) return false;
  const foreignKeys = Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys);
  const legacyAlterTable = Number(db.prepare('PRAGMA legacy_alter_table').get().legacy_alter_table);
  let began = false;
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('PRAGMA legacy_alter_table=ON');
    db.exec('BEGIN IMMEDIATE');
    began = true;
    const lockedCard = db.prepare("PRAGMA table_info('workbench_handoffs')").all().find((column) => column.name === 'card_id');
    if (!lockedCard || lockedCard.notnull !== 1) {
      db.exec('ROLLBACK');
      began = false;
      return false;
    }
    const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='workbench_handoffs'").get();
    if (typeof table?.sql !== 'string') throw new Error('handoff-card-null-migration-schema-unavailable');
    const renamedSql = table.sql.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?workbench_handoffs\b/i,
      'CREATE TABLE workbench_handoffs__card_nullable');
    const createSql = renamedSql.replace(/(\bcard_id\s+TEXT)\s+NOT\s+NULL(\s+REFERENCES\s+workbench_cards\s*\(\s*id\s*\))/i, '$1$2');
    if (renamedSql === table.sql || createSql === renamedSql) throw new Error('handoff-card-null-migration-schema-unsupported');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_handoffs__card_nullable'").get()) {
      throw new Error('handoff-card-null-migration-temporary-table-exists');
    }
    const objects = db.prepare(`SELECT type,sql FROM sqlite_master
      WHERE tbl_name='workbench_handoffs' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name`).all();
    db.exec(createSql);
    const replacementCard = db.prepare("PRAGMA table_info('workbench_handoffs__card_nullable')").all().find((column) => column.name === 'card_id');
    if (!replacementCard || replacementCard.notnull !== 0) throw new Error('handoff-card-null-migration-schema-unsupported');
    const copyColumns = db.prepare("PRAGMA table_xinfo('workbench_handoffs')").all()
      .filter((column) => column.hidden === 0).map((column) => quoteIdentifier(column.name)).join(',');
    if (!copyColumns) throw new Error('handoff-card-null-migration-columns-unavailable');
    db.exec(`INSERT INTO workbench_handoffs__card_nullable (${copyColumns}) SELECT ${copyColumns} FROM workbench_handoffs`);
    db.exec('DROP TABLE workbench_handoffs');
    db.exec('ALTER TABLE workbench_handoffs__card_nullable RENAME TO workbench_handoffs');
    for (const object of objects) db.exec(object.sql);
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) throw new Error('handoff-card-null-migration-foreign-key-check-failed');
    db.exec('COMMIT');
    began = false;
    return true;
  } catch (error) {
    if (began) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    throw error;
  } finally {
    db.exec(`PRAGMA legacy_alter_table=${legacyAlterTable ? 'ON' : 'OFF'}`);
    db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`);
  }
}
