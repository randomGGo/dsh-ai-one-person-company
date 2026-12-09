export const UPDATE_MAINTENANCE_ACTIVE = 'workbench-update-maintenance-active';

export function assertOperatingSchemaReadyForLiveUpdate(db) {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index')").all().map(row => row.name));
  const required = [
    'workbench_github_release_changes', 'workbench_github_upgrade_tasks',
    'workbench_operating_projects', 'workbench_operating_project_progress', 'workbench_operating_capabilities', 'workbench_operating_capability_history',
    'workbench_operating_preferences', 'workbench_operating_team', 'workbench_attention_visibility', 'workbench_archive_recovery_policy',
    'workbench_github_project_bindings', 'workbench_github_project_observations',
    'workbench_project_douyin_settings', 'workbench_project_douyin_accounts',
    'workbench_archive_recovery_pending_tasks', 'workbench_archive_recovery_pending_agent_instructions',
    'workbench_operating_source_attention', 'operations_source_active',
    'idx_workbench_github_project_observations_source',
    'workbench_task_attention_records', 'idx_task_attention_handoff',
  ];
  if (required.some(name => !names.has(name))
    || !db.prepare('PRAGMA table_info(workbench_operating_capabilities)').all().some(row => row.name === 'updated_at')
    || !db.prepare('PRAGMA table_info(workbench_archive_recovery_pending_tasks)').all().some(row => row.name === 'source_evidence_json')) {
    throw new Error('live-update-cold-install-required');
  }
}

export function readUpdateMaintenanceQueueHandoffs(db) {
  return db.prepare(`SELECT h.id AS handoffId,h.card_id AS cardId,q.seq AS queueSeq,q.requested_at AS requestedAt,q.state AS queueState,
      h.execution_status AS executionStatus,h.execution_session_id,h.execution_request_id,h.execution_source_id,
      h.execution_prompt_intent_at,h.execution_prompt_intent_session_id,h.execution_prompt_intent_request_id,
      h.execution_prompt_intent_authorization_id
    FROM workbench_execution_queue q JOIN workbench_handoffs h ON h.id=q.handoff_id
    WHERE q.state IN ('queued','queued_paused') OR (q.state='claimed' AND h.execution_status='interrupted')
    ORDER BY CASE q.state WHEN 'claimed' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,q.seq LIMIT 50`).all().map((row) => ({
      handoffId: row.handoffId,
      cardId: row.cardId,
      queueSeq: row.queueSeq,
      requestedAt: row.requestedAt,
      queueState: row.queueState,
      executionStatus: row.executionStatus,
      notStartedEvidence: {
        noSession: row.execution_session_id == null,
        noRequest: row.execution_request_id == null,
        noSourceRequest: row.execution_source_id == null,
        noPromptIntent: row.execution_prompt_intent_at == null
          && row.execution_prompt_intent_session_id == null
          && row.execution_prompt_intent_request_id == null
          && row.execution_prompt_intent_authorization_id == null,
      },
    }));
}

export function createUpdateMaintenance({ initialOperationId = null, readPersistentOperation = () => null, hasAutomaticActivity = () => false, prepareToResume = () => {} } = {}) {
  let operationId = initialOperationId;
  let inFlightActions = 0;
  let inFlightProductActions = 0;

  const isActive = () => operationId !== null;
  const status = () => ({ active: isActive(), inFlightActions, ...(operationId ? { operationId } : {}) });

  return {
    isActive,
    status,
    begin(id) {
      if (isActive()) {
        if (id !== operationId) throw new Error('workbench-update-maintenance-already-owned');
        return status();
      }
      const persisted = readPersistentOperation();
      if (persisted && persisted !== id) throw new Error('workbench-live-update-held-by-coordinator');
      if (inFlightProductActions) throw new Error('workbench-update-product-action-in-progress');
      if (hasAutomaticActivity()) throw new Error('workbench-update-automation-active');
      operationId = id;
      return status();
    },
    end(id) {
      if (!isActive()) return false;
      if (id !== operationId) throw new Error('workbench-update-maintenance-owner-mismatch');
      if (readPersistentOperation()) throw new Error('workbench-live-update-held-by-coordinator');
      prepareToResume();
      operationId = null;
      return true;
    },
    async run(action, canChangeAutomation = false) {
      if (isActive()) throw new Error(UPDATE_MAINTENANCE_ACTIVE);
      inFlightActions++;
      if (canChangeAutomation) inFlightProductActions++;
      try { return await action(); }
      finally {
        inFlightActions--;
        if (canChangeAutomation) inFlightProductActions--;
      }
    },
  };
}

export function hasEnabledWorkbenchAutomation(db, now = Date.now()) {
  return Boolean(
    db.prepare('SELECT 1 FROM workbench_ceo_schedule_binding WHERE slot=1 AND enabled=1').get()
    || db.prepare(`SELECT 1 FROM workbench_ceo_schedule_occurrences WHERE status='processing' LIMIT 1`).get()
    || db.prepare('SELECT 1 FROM workbench_ceo_lifecycle_patrol WHERE slot=1 AND enabled=1').get()
    || db.prepare('SELECT 1 FROM workbench_preview_douyin_accounts WHERE tracking_enabled=1 LIMIT 1').get()
    || db.prepare(`SELECT 1 FROM workbench_goal_workflow_continuations
      WHERE status='active' AND expires_at>? LIMIT 1`).get(now),
  );
}
