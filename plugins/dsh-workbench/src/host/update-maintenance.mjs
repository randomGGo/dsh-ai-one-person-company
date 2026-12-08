export const UPDATE_MAINTENANCE_ACTIVE = 'workbench-update-maintenance-active';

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
