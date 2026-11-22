export function createTargetAttributionIntake({ store, unassignedTargetHandoff } = {}) {
  if (!store?.db || typeof store.getUnassignedTarget !== 'function'
    || typeof unassignedTargetHandoff?.createAttributionHandoff !== 'function'
    || typeof unassignedTargetHandoff?.getTargetForAttributionHandoff !== 'function') {
    throw new Error('target-attribution-intake-dependencies-invalid');
  }

  function ensurePendingAttribution({ targetId, expectedRevision } = {}) {
    if (typeof targetId !== 'string' || !targetId.trim() || targetId.length > 80
      || !Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error('target-attribution-intake-input-invalid');

    const target = store.getUnassignedTarget(targetId);
    if (!target) throw new Error('unassigned-target-not-found');
    const row = store.db.prepare('SELECT revision,card_id,attribution_question FROM workbench_unassigned_targets WHERE id=?').get(targetId);
    if (row.revision !== expectedRevision) return { status: 'stale', targetId, expectedRevision, currentRevision: row.revision };
    if (row.card_id !== null) return { status: 'already-attributed', targetId, targetRevision: row.revision, cardId: row.card_id };
    if (row.attribution_question) return { status: 'needs-clarification', targetId, targetRevision: row.revision,
      attributionQuestion: row.attribution_question };

    const existing = store.db.prepare(`SELECT handoff_id FROM workbench_unassigned_target_attribution_handoffs
      WHERE target_id=? AND target_revision=?`).get(targetId, row.revision);
    const handoff = existing
      ? store.getHandoff(existing.handoff_id)
      : unassignedTargetHandoff.createAttributionHandoff(targetId);
    if (!handoff) throw new Error('target-attribution-handoff-readback-unavailable');

    const binding = unassignedTargetHandoff.getTargetForAttributionHandoff(handoff.id);
    const currentRow = store.db.prepare('SELECT revision,card_id,attribution_question FROM workbench_unassigned_targets WHERE id=?').get(targetId);
    if (!binding || binding.targetRevision !== expectedRevision || currentRow.revision !== expectedRevision
      || currentRow.card_id !== null || currentRow.attribution_question) {
      return { status: 'stale', targetId, expectedRevision, currentRevision: currentRow.revision,
        handoffId: handoff.id, handoffStatus: handoff.execution?.status ?? null };
    }
    return { status: handoff.execution.status, targetId, targetRevision: expectedRevision,
      handoffId: handoff.id, handoff };
  }

  return Object.freeze({ ensurePendingAttribution });
}
