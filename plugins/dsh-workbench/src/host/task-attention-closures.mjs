const ISSUE_KINDS = new Set(['review', 'workflow', 'delivery', 'github-upgrade']);
const MAX_ISSUES = 500;

function validText(value, max = 160) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
}

function validDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validIssue(issue) {
  return issue && Object.keys(issue).every(key => ['issueId', 'kind', 'handoffId', 'sourceRef', 'openedAt'].includes(key))
    && validText(issue.issueId) && ISSUE_KINDS.has(issue.kind) && validText(issue.handoffId, 80)
    && validText(issue.sourceRef) && validDate(issue.openedAt)
    && (issue.kind === 'review' && issue.issueId === `review:${issue.sourceRef}`
      || issue.kind === 'workflow' && issue.issueId === `decision:${issue.sourceRef}`
      || issue.kind === 'delivery' && issue.issueId === `delivery:${issue.handoffId}:${issue.sourceRef}`
      || issue.kind === 'github-upgrade' && issue.issueId === `github-upgrade:${issue.handoffId}`
        && issue.sourceRef === issue.handoffId);
}

function deliveryParts(sourceRef) {
  const match = /^([A-Za-z0-9_-]{1,80}):(\d{1,6})$/.exec(sourceRef);
  return match ? { stepId: match[1], attempt: Number(match[2]) } : null;
}

export function createTaskAttentionClosureService({ store, getWorkflow = () => null }) {
  if (!store?.db || typeof store.getHandoff !== 'function' || typeof getWorkflow !== 'function') {
    throw new Error('task-attention-closure-store-required');
  }

  store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_task_attention_records (
    issue_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('review','workflow','delivery','github-upgrade')),
    handoff_id TEXT NOT NULL,
    source_ref TEXT NOT NULL,
    opened_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open','resolved')),
    processed_at TEXT,
    result TEXT,
    receipt_ref TEXT,
    CHECK ((status='open' AND processed_at IS NULL AND result IS NULL AND receipt_ref IS NULL)
      OR (status='resolved' AND processed_at IS NOT NULL AND result IS NOT NULL AND receipt_ref IS NOT NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_task_attention_handoff ON workbench_task_attention_records(handoff_id,opened_at,issue_id);`);

  function receiptFor(issue) {
    if (issue.kind === 'review') {
      const request = store.listReviewRequests?.({ handoffIds: [issue.handoffId] })
        ?.find(item => item.id === issue.sourceRef);
      if (!request || !['accepted', 'rejected'].includes(request.status) || request.resultBinding === 'stale'
        || !validDate(request.decidedAt) || request.decidedBy !== 'owner') return null;
      return { processedAt: request.decidedAt, result: request.status,
        receiptRef: `review:${request.id}:${request.resultDigest}` };
    }
    if (issue.kind === 'workflow') {
      const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_goal_workflow_decisions'").get();
      if (!exists) return null;
      const row = store.db.prepare(`SELECT decision_id,root_handoff_id,task_handoff_id,status,updated_at,answer_json,result_digest
        FROM workbench_goal_workflow_decisions WHERE decision_id=?`).get(issue.sourceRef);
      if (!row || row.root_handoff_id !== issue.handoffId || row.status !== 'answered' || !validDate(row.updated_at)) return null;
      let answer;
      try { answer = JSON.parse(row.answer_json); } catch { return null; }
      if (!answer || typeof answer.optionId !== 'string' || !answer.optionId) return null;
      return { processedAt: row.updated_at, result: validText(answer.label, 240) ? answer.label : answer.optionId,
        receiptRef: `workflow-decision:${row.decision_id}:${row.result_digest || answer.optionId}` };
    }
    if (issue.kind === 'delivery') {
      const parts = deliveryParts(issue.sourceRef);
      if (!parts) return null;
      const workflow = getWorkflow(issue.handoffId);
      if (!workflow || workflow.handoffId !== issue.handoffId) return null;
      const step = workflow.steps?.find(item => item.id === parts.stepId);
      const attempt = step?.attempts?.find(item => item.attempt === parts.attempt);
      const acceptance = attempt?.deliveryAcceptance;
      if (!acceptance || !validDate(acceptance.acceptedAt) || !/^[a-f0-9]{64}$/i.test(acceptance.resultDigest ?? '')) return null;
      return { processedAt: acceptance.acceptedAt, result: 'accepted',
        receiptRef: `workflow-delivery:${issue.handoffId}:${parts.stepId}:${parts.attempt}:${acceptance.resultDigest.toLowerCase()}` };
    }
    const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_github_upgrade_tasks'").get();
    if (!exists) return null;
    const row = store.db.prepare('SELECT decision,decided_at FROM workbench_github_upgrade_tasks WHERE handoff_id=?')
      .get(issue.handoffId);
    if (!row || !['accepted', 'returned'].includes(row.decision) || !validDate(row.decided_at)) return null;
    return { processedAt: row.decided_at, result: row.decision,
      receiptRef: `github-upgrade:${issue.handoffId}:${row.decision}` };
  }

  function syncTaskAttentionRecords({ issues } = {}) {
    if (!Array.isArray(issues) || issues.length > MAX_ISSUES || issues.some(issue => !validIssue(issue))) {
      throw new Error('task-attention-issues-invalid');
    }
    const current = new Map();
    for (const issue of issues) {
      if (!store.getHandoff(issue.handoffId)) throw new Error('task-attention-task-unavailable');
      const prior = current.get(issue.issueId);
      if (prior && JSON.stringify(prior) !== JSON.stringify(issue)) throw new Error('task-attention-issue-conflict');
      current.set(issue.issueId, issue);
    }

    return store.transaction(() => {
      const insert = store.db.prepare(`INSERT OR IGNORE INTO workbench_task_attention_records
        (issue_id,kind,handoff_id,source_ref,opened_at,status) VALUES(?,?,?,?,?,'open')`);
      const read = store.db.prepare('SELECT * FROM workbench_task_attention_records WHERE issue_id=?');
      for (const issue of current.values()) {
        insert.run(issue.issueId, issue.kind, issue.handoffId, issue.sourceRef, new Date(issue.openedAt).toISOString());
        const saved = read.get(issue.issueId);
        if (!saved || saved.kind !== issue.kind || saved.handoff_id !== issue.handoffId || saved.source_ref !== issue.sourceRef) {
          throw new Error('task-attention-issue-conflict');
        }
      }
      const open = store.db.prepare("SELECT * FROM workbench_task_attention_records WHERE status='open' ORDER BY opened_at,issue_id").all();
      const close = store.db.prepare(`UPDATE workbench_task_attention_records SET status='resolved',processed_at=?,result=?,receipt_ref=?
        WHERE issue_id=? AND status='open'`);
      for (const row of open) {
        if (current.has(row.issue_id)) continue;
        let receipt = null;
        try { receipt = receiptFor({ issueId: row.issue_id, kind: row.kind, handoffId: row.handoff_id, sourceRef: row.source_ref }); }
        catch { /* keep the original alert open until its receipt can be checked */ }
        if (receipt) close.run(receipt.processedAt, receipt.result, receipt.receiptRef, row.issue_id);
      }
      return store.db.prepare(`SELECT issue_id AS issueId,kind,handoff_id AS handoffId,source_ref AS sourceRef,
        opened_at AS openedAt,status,processed_at AS processedAt,result,receipt_ref AS receiptRef
        FROM workbench_task_attention_records WHERE status='open' ORDER BY opened_at,issue_id`).all();
    });
  }

  function listTaskAttentionRecords({ handoffId } = {}) {
    if (!validText(handoffId, 80) || !store.getHandoff(handoffId)) throw new Error('task-attention-task-unavailable');
    return store.db.prepare(`SELECT issue_id AS issueId,kind,handoff_id AS handoffId,source_ref AS sourceRef,
      opened_at AS openedAt,status,processed_at AS processedAt,result,receipt_ref AS receiptRef
      FROM workbench_task_attention_records WHERE handoff_id=? ORDER BY opened_at,issue_id`).all(handoffId);
  }

  return { syncTaskAttentionRecords, listTaskAttentionRecords };
}
