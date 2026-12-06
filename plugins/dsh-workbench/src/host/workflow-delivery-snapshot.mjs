import { createHash, randomUUID } from 'node:crypto';
import { inspectRequiredFiles } from './workflow-file-delivery.mjs';

export function createWorkflowDeliverySnapshots(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS workbench_workflow_delivery_snapshots (
      id TEXT PRIMARY KEY,
      source_handoff_id TEXT NOT NULL REFERENCES workbench_handoffs(id) ON DELETE CASCADE,
      binding_json TEXT NOT NULL,
      files_json TEXT NOT NULL
    )`);
  const insert = store.db.prepare('INSERT INTO workbench_workflow_delivery_snapshots VALUES (?,?,?,?)');
  const find = store.db.prepare('SELECT files_json FROM workbench_workflow_delivery_snapshots WHERE id=? AND source_handoff_id=? AND binding_json=?');
  const bindingOf = ({ rootHandoffId, stepId, sourceHandoffId, sourceSessionId, sourceRequestId, attempt, resultDigest }) =>
    JSON.stringify([rootHandoffId, stepId, sourceHandoffId, sourceSessionId, sourceRequestId, attempt, resultDigest]);
  const digestOf = text => createHash('sha256').update(text, 'utf8').digest('hex');

  function capture({ root, requiredFiles, ...binding }) {
    const isCeoAssignment = store.db.prepare(`SELECT 1 FROM workbench_ceo_goal_plans p
      JOIN workbench_ceo_goal_automation a ON a.target_id=p.target_id AND a.plan_handoff_id=p.handoff_id
      WHERE json_extract(p.receipt_json,'$.handoffId')=?`);
    const hasGitBinding = store.db.prepare('SELECT 1 FROM workbench_task_workspace_bindings WHERE handoff_id=?');
    if (!isCeoAssignment.get(binding.rootHandoffId) || hasGitBinding.get(binding.sourceHandoffId)) return null;
    const inspection = inspectRequiredFiles({ root, requiredFiles, readContent: true });
    const files = inspection.captured;
    if (!files?.every(file => typeof file.preview === 'string' && digestOf(file.preview) === file.digest)) return null;
    const id = randomUUID();
    insert.run(id, binding.sourceHandoffId, bindingOf(binding), JSON.stringify(files));
    return { snapshotId: id };
  }

  function read(binding, file) {
    if (!binding.snapshotId || typeof binding.sourceHandoffId !== 'string') return null;
    const row = find.get(binding.snapshotId, binding.sourceHandoffId, bindingOf(binding));
    const artifact = row && JSON.parse(row.files_json).find(item => item.path === file);
    return artifact?.status === 'verified' && typeof artifact.preview === 'string'
      && digestOf(artifact.preview) === artifact.digest ? artifact : null;
  }

  return { capture, read, verify: (binding, files) => files.every(file => read(binding, file.path)?.digest === file.digest) };
}
