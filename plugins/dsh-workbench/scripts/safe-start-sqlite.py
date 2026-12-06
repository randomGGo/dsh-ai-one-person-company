"""Inspect and back up the Workbench SQLite database without opening it for writing."""

import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import time


SAFE_STATES = (
    ("workbench_execution_queue", "state", ("queued_paused", "cancelled", "done")),
    ("workbench_handoffs", "execution_status", ("pending", "completed", "failed", "interrupted")),
    ("workbench_goal_workflow_continuation_tasks", "status", ("completed", "failed", "cancelled")),
    ("workbench_goal_workflow_change_queue", "status", ("completed", "blocked")),
    ("workbench_ceo_controlled_occurrences", "status", ("completed", "cancelled")),
    ("workbench_ceo_schedule_occurrences", "status", ("processed", "stale", "failed")),
)
PATROL_TABLE = "workbench_ceo_lifecycle_patrol"
CEO_STORAGE_TABLES = {
    "workbench_ceo_goal_automation",
    "workbench_ceo_project_workspaces",
    "workbench_workflow_delivery_snapshots",
}


def digest(value):
    return hashlib.sha256(json.dumps(
        value, ensure_ascii=False, separators=(",", ":"), allow_nan=False,
        default=lambda item: {"blobHex": item.hex()},
    ).encode("utf-8")).hexdigest()


def readonly(database):
    if not database.is_absolute() or not database.is_file() or database.resolve(strict=True) != database or database.stat().st_nlink != 1:
        raise RuntimeError("safe-start-database-path-invalid")
    connection = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=5)
    connection.execute("PRAGMA query_only=ON")
    return connection


def gate(connection):
    blockers = []
    try:
        for table, column, allowed in SAFE_STATES:
            placeholders = ",".join("?" for _ in allowed)
            if connection.execute(
                f'SELECT 1 FROM "{table}" WHERE "{column}" IS NULL OR "{column}" NOT IN ({placeholders}) LIMIT 1', allowed,
            ).fetchone():
                blockers.append(table)
        for table in ("workbench_ceo_schedule_binding", PATROL_TABLE):
            if connection.execute(f'SELECT enabled FROM "{table}" WHERE slot=1').fetchall() != [(0,)]:
                blockers.append(table)
        if connection.execute("SELECT 1 FROM workbench_preview_douyin_accounts WHERE tracking_enabled IS NOT 0 LIMIT 1").fetchone():
            blockers.append("workbench_preview_douyin_accounts")
        if connection.execute("SELECT 1 FROM workbench_ceo_schedule_occurrences WHERE admission_unknown IS NOT 0 LIMIT 1").fetchone():
            blockers.append("ceo_schedule_admission_unknown")
        now = time.time_ns() // 1_000_000
        for table in ("workbench_native_text_authorizations", "workbench_ceo_controlled_grants"):
            if connection.execute(
                f'SELECT 1 FROM "{table}" WHERE revoked_at IS NULL AND expires_at>? AND model_requests<max_model_requests LIMIT 1', (now,),
            ).fetchone():
                blockers.append(table)
        if connection.execute(
            """SELECT 1 FROM workbench_goal_workflow_continuations WHERE status='active' AND expires_at>?
               AND dispatches<max_dispatches AND model_requests<max_model_requests LIMIT 1""", (now,),
        ).fetchone():
            blockers.append("workbench_goal_workflow_continuations")
    except sqlite3.OperationalError:
        blockers.append("startup-gate-schema-unsupported")
    return sorted(set(blockers))


def inspect_database(database):
    connection = readonly(database)
    try:
        connection.execute("BEGIN")
        if connection.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise RuntimeError("safe-start-database-integrity-failed")
        if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise RuntimeError("safe-start-database-foreign-key-failed")
        schema = connection.execute(
            "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
        ).fetchall()
        user_version = connection.execute("PRAGMA user_version").fetchone()[0]
        table_summaries = []
        live_patrol_summary = None
        for kind, name, _, _ in schema:
            if kind != "table":
                continue
            quoted = '"' + name.replace('"', '""') + '"'
            cursor = connection.execute("SELECT * FROM " + quoted)
            rows = list(cursor) if name == PATROL_TABLE else cursor
            hashes = sorted(digest(row) for row in rows)
            table_summaries.append([name, len(hashes), digest(hashes)])
            if name == PATROL_TABLE:
                columns = [column[0] for column in cursor.description]
                if {"slot", "enabled", "stopped_at"}.issubset(columns):
                    slot, enabled, stopped_at = (columns.index(key) for key in ("slot", "enabled", "stopped_at"))
                    # A normal Workbench unload records the stop of the disabled patrol.
                    live_hashes = sorted(digest(row[:stopped_at] + (None,) + row[stopped_at + 1:])
                                         if row[slot] == 1 and row[enabled] == 0 else digest(row) for row in rows)
                    live_patrol_summary = [name, len(live_hashes), digest(live_hashes)]
        baseline_schema = [row for row in schema if row[0] != "table" or row[1] not in CEO_STORAGE_TABLES]
        baseline_summaries = [summary for summary in table_summaries if summary[0] not in CEO_STORAGE_TABLES]
        live_summaries = [live_patrol_summary if live_patrol_summary and summary[0] == PATROL_TABLE else summary
                          for summary in table_summaries]
        return {
            "integrity": "ok",
            "foreignKeys": 0,
            "schemaHash": digest([user_version, schema]),
            "dataHash": digest(table_summaries),
            "ceoStorageTables": sum(kind == "table" and name in CEO_STORAGE_TABLES for kind, name, _, _ in schema),
            "ceoStorageBaselineSchemaHash": digest([user_version, baseline_schema]),
            "ceoStorageBaselineDataHash": digest(baseline_summaries),
            "ceoStorageBaselineLiveDataHash": digest([summary for summary in live_summaries if summary[0] not in CEO_STORAGE_TABLES]),
            "liveUpdateDataHash": digest(live_summaries),
            "rowCount": sum(table[1] for table in table_summaries),
            "tables": len(table_summaries),
            "blockers": gate(connection),
        }
    finally:
        connection.close()


def backup_database(database, snapshot):
    if not snapshot.is_absolute() or snapshot.parent.resolve(strict=True) != snapshot.parent:
        raise RuntimeError("safe-start-snapshot-path-invalid")
    before = inspect_database(database)
    if before["blockers"]:
        return before
    deadline = time.monotonic() + 60

    def check_deadline(*_):
        if time.monotonic() > deadline:
            raise RuntimeError("safe-start-backup-timeout")

    with snapshot.open("xb"):
        pass
    try:
        source = readonly(database)
        try:
            target = sqlite3.connect(snapshot)
            try:
                source.backup(target, pages=256, progress=check_deadline)
            finally:
                target.close()
        finally:
            source.close()
        saved = inspect_database(snapshot)
        after = inspect_database(database)
        if any(row != before for row in (saved, after)):
            raise RuntimeError("safe-start-backup-readback-mismatch")
        return {**saved, "backupCreated": True}
    except Exception:
        snapshot.unlink()
        raise


def main():
    parser = argparse.ArgumentParser()
    subcommands = parser.add_subparsers(dest="operation", required=True)
    subcommands.add_parser("inspect").add_argument("database", type=Path)
    backup = subcommands.add_parser("backup")
    backup.add_argument("database", type=Path)
    backup.add_argument("snapshot", type=Path)
    args = parser.parse_args()
    report = inspect_database(args.database) if args.operation == "inspect" else backup_database(args.database, args.snapshot)
    print(json.dumps(report, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as error:
        message = str(error)
        print(message if message.startswith("safe-start-") else "safe-start-database-inspection-failed", file=sys.stderr)
        raise SystemExit(1)
