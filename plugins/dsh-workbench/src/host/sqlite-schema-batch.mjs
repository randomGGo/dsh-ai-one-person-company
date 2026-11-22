export function withSchemaSavepoint(db, initialize) {
  // A savepoint also works when the caller already owns a transaction.
  db.exec('SAVEPOINT workbench_schema_batch');
  try {
    initialize();
    db.exec('RELEASE workbench_schema_batch');
  } catch (error) {
    db.exec('ROLLBACK TO workbench_schema_batch; RELEASE workbench_schema_batch');
    throw error;
  }
}

export function execAtomicSchema(db, sql) {
  withSchemaSavepoint(db, () => db.exec(sql));
}

// Call within the schema transaction so a failed replacement keeps the old index.
export function ensureIndexDefinition(db, name, sql) {
  const index = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='index' AND name=? COLLATE NOCASE").get(name);
  if (index?.sql === sql) return;
  if (index) db.exec(`DROP INDEX main."${name.replaceAll('"', '""')}"`);
  db.exec(sql);
}
