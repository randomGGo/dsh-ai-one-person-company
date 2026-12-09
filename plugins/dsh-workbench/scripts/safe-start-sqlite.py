"""Inspect and back up the Workbench SQLite database without opening it for writing."""

import argparse
import hashlib
import json
from pathlib import Path
import re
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
OPERATIONS_STORAGE_TABLES = {
    "workbench_archive_recovery_policy",
    "workbench_archive_recovery_conflicts",
    "workbench_archive_recovery_pending_tasks",
    "workbench_archive_recovery_pending_agent_instructions",
    "workbench_attention_visibility",
    "workbench_github_project_bindings",
    "workbench_github_project_observations",
    "workbench_github_release_changes",
    "workbench_github_upgrade_tasks",
    "workbench_operating_capabilities",
    "workbench_operating_capability_history",
    "workbench_operating_preferences",
    "workbench_operating_projects",
    "workbench_operating_project_progress",
    "workbench_operating_source_attention",
    "workbench_operating_team",
    "workbench_project_douyin_accounts",
    "workbench_project_douyin_settings",
    "workbench_task_attention_records",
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


def rotation_lane_sql(queue_alias="q", authorization_id=None, correlated_queue=True):
    authorization_match = "" if authorization_id is None else f"AND rotation_grant.authorization_id={authorization_id}"
    queue_join = "" if correlated_queue else f"JOIN workbench_execution_queue {queue_alias} ON {queue_alias}.handoff_id=h.id"
    queue_match = f"{queue_alias}.handoff_id=h.id AND " if correlated_queue else ""
    return f"""EXISTS (
        SELECT 1 FROM workbench_handoffs h
        {queue_join}
        JOIN workbench_execution_slot_parks p ON p.handoff_id=h.id
        JOIN workbench_agent_session_bindings b ON b.task_id=h.id AND b.employee_id=h.agent_id
        JOIN workbench_agent_session_switch_intents i ON i.task_id=h.id AND i.employee_id=h.agent_id
        JOIN workbench_context_governance c ON c.handoff_id=h.id
        JOIN workbench_native_text_authorizations rotation_grant
          ON rotation_grant.authorization_id=h.execution_prompt_intent_authorization_id
         AND rotation_grant.handoff_id=h.id AND rotation_grant.employee_id=h.agent_id
        WHERE {queue_match}{queue_alias}.state='claimed'
          AND {queue_alias}.pause_reason=?
          AND h.card_id IS NOT NULL
          AND CASE WHEN json_valid(h.snapshot_json) THEN
            COALESCE(json_extract(h.snapshot_json,'$.purpose'),'')!='query'
            AND COALESCE(json_extract(h.snapshot_json,'$.archiveRecovery'),0)=0
            AND COALESCE(json_extract(h.snapshot_json,'$.ceoPlanScope'),0)=0
            AND COALESCE(json_extract(h.snapshot_json,'$.ceoStaffingScope'),0)=0
          ELSE 0 END
          AND h.execution_status='interrupted' AND h.execution_result_json IS NULL
          AND h.execution_source_id IS NULL
          AND h.execution_session_id IS NOT NULL AND h.execution_request_id IS NOT NULL
          AND h.execution_prompt_intent_at IS NOT NULL
          AND h.execution_prompt_intent_authorization_id=rotation_grant.authorization_id
          AND h.execution_prompt_intent_session_id=h.execution_session_id
          AND h.execution_prompt_intent_request_id=h.execution_request_id
          AND p.status='parked' AND p.session_id=h.execution_session_id
          AND p.request_id=h.execution_request_id AND p.terminal_seq>=0
          AND length(trim(p.terminal_turn))>0
          AND i.status='ready' AND i.target_session_id IS NULL AND i.target_request_id IS NULL
          AND i.from_session_id=h.execution_session_id AND i.expected_binding_version=b.binding_version
          AND b.session_id=h.execution_session_id
          AND NOT EXISTS (SELECT 1 FROM workbench_agent_session_switch_intents i2
            WHERE i2.task_id=h.id AND i2.status IN ('requested','ready','blocked','draining')
              AND i2.intent_id!=i.intent_id)
          AND CASE WHEN json_valid(i.resume_packet_json) THEN
            json_extract(i.resume_packet_json,'$.status')='ready'
            AND json_extract(i.resume_packet_json,'$.executionBinding.status')='running'
            AND json_extract(i.resume_packet_json,'$.executionBinding.sessionId')=h.execution_session_id
            AND json_extract(i.resume_packet_json,'$.executionBinding.requestId')=h.execution_request_id
            AND json_extract(i.resume_packet_json,'$.checkpointVersion')=c.version
            AND length(json_extract(i.resume_packet_json,'$.summaryDigest'))=64
            AND json_extract(i.resume_packet_json,'$.summaryDigest') NOT GLOB '*[^0-9a-f]*'
          ELSE 0 END
          AND rotation_grant.revoked_at IS NULL AND rotation_grant.expires_at>{int(time.time_ns() // 1_000_000)}
          AND rotation_grant.model_requests>0 AND rotation_grant.model_requests<rotation_grant.max_model_requests
          AND rotation_grant.allow_archive_excerpts=0 AND rotation_grant.allow_dsh_file_tools=0
          AND rotation_grant.target_attribution_scope_digest IS NULL
          AND rotation_grant.target_attribution_scope_json IS NULL
          {authorization_match}
          AND NOT EXISTS (SELECT 1 FROM workbench_ceo_controlled_occurrences co WHERE co.handoff_id=h.id)
          AND NOT EXISTS (SELECT 1 FROM workbench_goal_workflow_continuation_tasks wt
            WHERE wt.handoff_id=h.id OR wt.root_handoff_id=h.id)
          AND NOT EXISTS (SELECT 1 FROM workbench_managed_session_execution_choices mc
            WHERE mc.handoff_id=h.id AND (mc.mode='reuse' OR mc.native_session_settings_json IS NOT NULL))
    )"""


def has_rotation_claim(connection, checkpoint_id):
    return bool(connection.execute(
        "SELECT 1 FROM workbench_execution_queue WHERE state='claimed' AND pause_reason=? LIMIT 1",
        ("workbench-live-rotation:" + checkpoint_id,),
    ).fetchone())


def gate(connection, checkpoint_id=None):
    blockers = []
    try:
        rotation_claim = bool(checkpoint_id and has_rotation_claim(connection, checkpoint_id))
        for table, column, allowed in SAFE_STATES:
            placeholders = ",".join("?" for _ in allowed)
            if table == "workbench_execution_queue" and rotation_claim:
                queue_lane = rotation_lane_sql("q")
                sql = f'''SELECT 1 FROM "{table}" q WHERE q."{column}" IS NULL
                    OR (q."{column}" NOT IN ({placeholders}) AND NOT (q."{column}"='claimed' AND {queue_lane})) LIMIT 1'''
                params = (*allowed, "workbench-live-rotation:" + checkpoint_id)
            else:
                sql = f'SELECT 1 FROM "{table}" WHERE "{column}" IS NULL OR "{column}" NOT IN ({placeholders}) LIMIT 1'
                params = allowed
            if connection.execute(
                sql, params,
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
        native_checkpoint_exception = """
            AND NOT (n.model_requests=0 AND n.allow_archive_excerpts=0 AND n.allow_dsh_file_tools=0
              AND EXISTS(SELECT 1 FROM workbench_execution_queue q
                JOIN workbench_handoffs h ON h.id=q.handoff_id
                WHERE q.handoff_id=n.handoff_id AND q.state='queued_paused' AND q.pause_reason=?
                  AND length(q.scope_binding_sha256)=64 AND h.execution_status='pending'
                  AND h.execution_request_id IS NULL AND h.execution_session_id IS NULL
                  AND h.execution_source_id IS NULL AND h.execution_prompt_intent_at IS NULL))
        """ if checkpoint_id else ""
        if rotation_claim:
            lane = rotation_lane_sql("q", "n.authorization_id", correlated_queue=False)
            native_checkpoint_exception += f" AND NOT ({lane})"
            native_params = (now, "workbench-live-update:" + checkpoint_id, "workbench-live-rotation:" + checkpoint_id)
        elif checkpoint_id:
            native_params = (now, "workbench-live-update:" + checkpoint_id)
        else:
            native_params = (now,)
        if connection.execute(
            """SELECT 1 FROM workbench_native_text_authorizations n WHERE n.revoked_at IS NULL
               AND n.expires_at>? AND n.model_requests<n.max_model_requests """ + native_checkpoint_exception + " LIMIT 1",
            native_params,
        ).fetchone():
            blockers.append("workbench_native_text_authorizations")
        if connection.execute(
            """SELECT 1 FROM workbench_ceo_controlled_grants WHERE revoked_at IS NULL AND expires_at>?
               AND model_requests<max_model_requests LIMIT 1""", (now,),
        ).fetchone():
            blockers.append("workbench_ceo_controlled_grants")
        if connection.execute(
            """SELECT 1 FROM workbench_goal_workflow_continuations WHERE status='active' AND expires_at>?
               AND dispatches<max_dispatches AND model_requests<max_model_requests LIMIT 1""", (now,),
        ).fetchone():
            blockers.append("workbench_goal_workflow_continuations")
    except sqlite3.OperationalError:
        blockers.append("startup-gate-schema-unsupported")
    return sorted(set(blockers))


def inspect_database(database, checkpoint_id=None):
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
        # A new index on an added table cannot modify a previous table. The exact target schema
        # (including these indexes) must still equal the reviewed migratedSchemaHash.
        operations_base_schema = [row for row in schema
                                  if not (row[0] in ("table", "index") and row[2] in OPERATIONS_STORAGE_TABLES)]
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
            "operationsStorageTables": sum(kind == "table" and name in OPERATIONS_STORAGE_TABLES for kind, name, _, _ in schema),
            "operationsStorageBaselineSchemaHash": digest([user_version, operations_base_schema]),
            "operationsStorageBaselineDataHash": digest([summary for summary in table_summaries if summary[0] not in OPERATIONS_STORAGE_TABLES]),
            "operationsStorageBaselineLiveDataHash": digest([summary for summary in live_summaries if summary[0] not in OPERATIONS_STORAGE_TABLES]),
            "rowCount": sum(table[1] for table in table_summaries),
            "tables": len(table_summaries),
            "blockers": gate(connection, checkpoint_id),
        }
    finally:
        connection.close()


def backup_database(database, snapshot, checkpoint_id=None):
    if not snapshot.is_absolute() or snapshot.parent.resolve(strict=True) != snapshot.parent:
        raise RuntimeError("safe-start-snapshot-path-invalid")
    before = inspect_database(database, checkpoint_id)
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
        saved = inspect_database(snapshot, checkpoint_id)
        after = inspect_database(database, checkpoint_id)
        if any(row != before for row in (saved, after)):
            raise RuntimeError("safe-start-backup-readback-mismatch")
        return {**saved, "backupCreated": True}
    except Exception:
        snapshot.unlink()
        raise


def main():
    parser = argparse.ArgumentParser()
    subcommands = parser.add_subparsers(dest="operation", required=True)
    inspect = subcommands.add_parser("inspect")
    inspect.add_argument("database", type=Path)
    inspect.add_argument("--live-checkpoint")
    backup = subcommands.add_parser("backup")
    backup.add_argument("database", type=Path)
    backup.add_argument("snapshot", type=Path)
    backup.add_argument("--live-checkpoint")
    args = parser.parse_args()
    checkpoint_id = args.live_checkpoint
    if checkpoint_id is not None and not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", checkpoint_id):
        raise RuntimeError("safe-start-live-checkpoint-invalid")
    report = (inspect_database(args.database, checkpoint_id) if args.operation == "inspect"
              else backup_database(args.database, args.snapshot, checkpoint_id))
    print(json.dumps(report, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as error:
        message = str(error)
        print(message if message.startswith("safe-start-") else "safe-start-database-inspection-failed", file=sys.stderr)
        raise SystemExit(1)
