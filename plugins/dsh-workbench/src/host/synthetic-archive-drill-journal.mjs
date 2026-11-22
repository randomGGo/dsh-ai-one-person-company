export const ARCHIVE_DRILL_JOURNAL_DDL = `
  CREATE TABLE IF NOT EXISTS workbench_archive_drill_journal (
    session_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('write', 'rollback')),
    writer_pid INTEGER NOT NULL,
    root_name TEXT NOT NULL,
    root_identity TEXT NOT NULL,
    sample_dir_identity TEXT NOT NULL,
    original_identity TEXT NOT NULL,
    backup_identity TEXT NOT NULL,
    stage_identity TEXT NOT NULL,
    baseline_digest TEXT NOT NULL CHECK (length(baseline_digest)=64),
    proposal_digest TEXT NOT NULL CHECK (length(proposal_digest)=64),
    state TEXT NOT NULL CHECK (state IN ('prepared', 'completed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, operation)
  ) STRICT;
`;

export function prepareArchiveDrillJournal(db, record) {
  const at = new Date().toISOString();
  const sql = [
    'INSERT INTO workbench_archive_drill_journal (session_id,operation,writer_pid,root_name,root_identity,',
    'sample_dir_identity,original_identity,backup_identity,stage_identity,baseline_digest,proposal_digest,state,created_at,updated_at)',
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?)",
    'ON CONFLICT(session_id,operation) DO UPDATE SET updated_at=excluded.updated_at',
    'WHERE workbench_archive_drill_journal.state=excluded.state',
    'AND workbench_archive_drill_journal.writer_pid=excluded.writer_pid',
    'AND workbench_archive_drill_journal.root_name=excluded.root_name',
    'AND workbench_archive_drill_journal.root_identity=excluded.root_identity',
    'AND workbench_archive_drill_journal.sample_dir_identity=excluded.sample_dir_identity',
    'AND workbench_archive_drill_journal.original_identity=excluded.original_identity',
    'AND workbench_archive_drill_journal.backup_identity=excluded.backup_identity',
    'AND workbench_archive_drill_journal.stage_identity=excluded.stage_identity',
    'AND workbench_archive_drill_journal.baseline_digest=excluded.baseline_digest',
    'AND workbench_archive_drill_journal.proposal_digest=excluded.proposal_digest',
  ].join(' ');
  const result = db.prepare(sql).run(record.sessionId, record.operation, process.pid, record.rootName,
    JSON.stringify(record.rootIdentity), JSON.stringify(record.sampleDirIdentity), JSON.stringify(record.originalIdentity),
    JSON.stringify(record.backupIdentity), JSON.stringify(record.stageIdentity), record.baselineDigest, record.proposalDigest, at, at);
  if (Number(result.changes) !== 1) throw new Error('archive-drill-journal-conflict');
}

export function completeArchiveDrillJournal(db, sessionId, operation) {
  const update = db.prepare("UPDATE workbench_archive_drill_journal SET state='completed',updated_at=? WHERE session_id=? AND operation=? AND state='prepared' AND writer_pid=?").run(new Date().toISOString(), sessionId, operation, process.pid);
  if (Number(update.changes) !== 1) throw new Error('archive-drill-journal-conflict');
}

export function listPreparedArchiveDrillJournal(db) {
  return db.prepare("SELECT * FROM workbench_archive_drill_journal WHERE state='prepared' ORDER BY created_at DESC,session_id,operation").all();
}
