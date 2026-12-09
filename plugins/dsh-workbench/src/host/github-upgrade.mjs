import { randomUUID } from 'node:crypto';
import { ACTIVE_PROJECT_NAME, DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { GITHUB_UPGRADE_BASELINE, GITHUB_UPGRADE_TAG } from '../shared/github-upgrade.mjs';
import { RELEASE_REPOSITORY } from '../shared/release-source.mjs';
import { readGitHubReleaseByTag } from './plugin-updater.mjs';

export const GITHUB_UPGRADE_CHECKLIST = [
  {
    id: 'task-archive',
    title: '任务归档与还原',
    action: '用一条独立测试任务，从任务列表或详情的「更多」点「归档」，再在顶部「归档」还原。',
    expected: '归档后从日常任务列表移出。还原后显示原编号和历史。',
    basis: '发行说明中的任务归档、还原及历史保留。',
  },
  {
    id: 'agent-reactivate',
    title: '重新启用归档或停用的 Agent',
    action: '使用获准的测试 Agent，在顶部「归档」找到已归档或停用的成员并重新启用。',
    expected: '成员恢复可用，沿用当前卡片分工和既有授权。',
    basis: '发行说明中的 Agent 统一归档与重新启用。',
  },
  {
    id: 'handoff-layout',
    title: '交办页排版',
    action: '在交办台打开「待安排」任务，在常用窗口及窄窗口查看「继续安排」和任务状态。',
    expected: '按钮完整可见且能使用，任务状态没有遮挡。',
    basis: '发行说明中的「继续安排」及交办台状态排版修复。',
  },
];
const PROJECT_CARD_ID = 'dsh-workbench-default-card-v1-workbench';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function currentProjectCard(store) {
  const card = store.getCard(PROJECT_CARD_ID);
  return card?.projectName && !card.archivedAt && !card.deletedAt ? card : null;
}

function normalizeRelease(value, tag) {
  const url = `https://github.com/${RELEASE_REPOSITORY}/releases/tag/${tag}`;
  if (!Number.isSafeInteger(value?.id) || value.id <= 0 || value.tag_name !== tag || value.html_url !== url
    || value.draft !== false || value.prerelease !== false || typeof value.published_at !== 'string'
    || !Number.isFinite(Date.parse(value.published_at))) throw new Error('github-upgrade-release-invalid');
  return { id: value.id, tag, url, publishedAt: new Date(value.published_at).toISOString() };
}

export function createGitHubUpgradeActions({ store, isOwnerAction, fetchImpl = globalThis.fetch }) {
  let refreshing = null;
  function requireOwner() {
    if (!isOwnerAction()) throw new Error('github-upgrade-owner-required');
  }

  function releaseRow(id) {
    return store.db.prepare(`SELECT * FROM workbench_github_release_changes
      WHERE project_name=? AND repository=? AND release_id=?`).get(ACTIVE_PROJECT_NAME, RELEASE_REPOSITORY, id);
  }

  function taskReceipt(row) {
    return { status: row.decision ?? 'pending', decidedAt: row.decided_at, reason: row.decision_reason };
  }

  function projectRelease(row) {
    const tasks = store.db.prepare(`SELECT u.*,h.card_id,h.goal,h.created_at FROM workbench_github_upgrade_tasks u
      JOIN workbench_handoffs h ON h.id=u.handoff_id WHERE u.change_id=? AND u.project_name=? AND u.repository=?
      ORDER BY u.is_primary DESC,h.created_at DESC,h.id`).all(row.release_id, row.project_name, row.repository);
    return {
      id: row.release_id, projectName: row.project_name, repository: row.repository, tag: row.tag,
      baselineTag: row.baseline_tag, url: row.url, publishedAt: row.published_at, observedAt: row.observed_at,
      tasks: tasks.map(task => ({
        id: task.handoff_id, cardId: task.card_id, goal: task.goal, ...taskReceipt(task),
        available: Boolean(store.getHandoff(task.handoff_id)),
      })),
    };
  }

  function listGitHubUpgradeReleases() {
    requireOwner();
    return store.db.prepare(`SELECT * FROM workbench_github_release_changes
      WHERE project_name=? AND repository=? ORDER BY published_at DESC,release_id DESC`)
      .all(ACTIVE_PROJECT_NAME, RELEASE_REPOSITORY).map(projectRelease);
  }

  async function refreshGitHubUpgradeRelease() {
    requireOwner();
    if (!currentProjectCard(store)) throw new Error('github-upgrade-project-unavailable');
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const signal = AbortSignal.timeout(10_000);
      const [baseline, release] = await Promise.all([GITHUB_UPGRADE_BASELINE, GITHUB_UPGRADE_TAG].map(async tag =>
        normalizeRelease(await readGitHubReleaseByTag(tag, { fetchImpl, signal }), tag)));
      if (baseline.id === release.id || baseline.publishedAt >= release.publishedAt) throw new Error('github-upgrade-baseline-invalid');
      return store.transaction(() => {
        store.db.prepare(`INSERT INTO workbench_github_release_changes
          (project_name,repository,release_id,tag,baseline_tag,url,published_at,observed_at)
          VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_name,repository,release_id) DO NOTHING`)
          .run(ACTIVE_PROJECT_NAME, RELEASE_REPOSITORY, release.id, release.tag, baseline.tag, release.url,
            release.publishedAt, new Date().toISOString());
        return projectRelease(releaseRow(release.id));
      });
    })();
    try { return await refreshing; }
    finally { refreshing = null; }
  }

  function createGitHubUpgradeHandoff({ releaseId, newRequestId } = {}) {
    requireOwner();
    if (!Number.isSafeInteger(releaseId) || (newRequestId !== undefined && (typeof newRequestId !== 'string' || !uuid.test(newRequestId)))) {
      throw new Error('github-upgrade-request-invalid');
    }
    return store.transaction(() => {
      const release = releaseRow(releaseId);
      if (!release) throw new Error('github-upgrade-release-unavailable');
      const primary = newRequestId === undefined;
      const prior = primary ? store.db.prepare(`SELECT handoff_id,change_id,project_name,repository FROM workbench_github_upgrade_tasks
        WHERE is_primary=1 AND change_id=? AND project_name=? AND repository=?`).get(releaseId, release.project_name, release.repository)
        : store.db.prepare(`SELECT u.handoff_id,u.change_id,u.project_name,u.repository FROM workbench_github_upgrade_tasks u
          JOIN workbench_handoffs h ON h.id=u.handoff_id WHERE h.request_id=? AND u.is_primary=0`).get(newRequestId);
      if (prior) {
        if (prior.change_id !== releaseId || prior.project_name !== release.project_name || prior.repository !== release.repository) throw new Error('request-id-conflict');
        return { ...projectRelease(release), submittedTaskId: prior.handoff_id };
      }
      const card = currentProjectCard(store);
      if (!card) throw new Error('github-upgrade-project-unavailable');
      const handoff = store.createHandoff({ requestId: newRequestId ?? randomUUID(), agentId: DEFAULT_CEO_AGENT_ID, cardId: card.id,
        goal: `${release.tag} 升级验收单（从 ${release.baseline_tag} 升级）`,
      }, (handoff) => {
        // The fixed CEO workflow has delivered the checklist in this transaction.
        // A completed execution has no model session and cannot enter the execution queue.
        store.db.prepare(`UPDATE workbench_handoffs SET execution_status='completed',execution_completed_at=? WHERE id=?`)
          .run(handoff.createdAt, handoff.id);
        store.db.prepare(`INSERT INTO workbench_github_upgrade_tasks
          (handoff_id,project_name,repository,change_id,is_primary,checklist_json) VALUES(?,?,?,?,?,?)`)
          .run(handoff.id, release.project_name, release.repository, releaseId, Number(primary), JSON.stringify(GITHUB_UPGRADE_CHECKLIST));
      }, { requireNew: true });
      return { ...projectRelease(release), submittedTaskId: handoff.id };
    });
  }

  function taskRow(handoffId) {
    if (typeof handoffId !== 'string' || !uuid.test(handoffId) || !store.getHandoff(handoffId)) throw new Error('github-upgrade-task-unavailable');
    const row = store.db.prepare('SELECT * FROM workbench_github_upgrade_tasks WHERE handoff_id=?').get(handoffId);
    if (!row) throw new Error('github-upgrade-task-unavailable');
    return row;
  }

  function taskView(row) {
    const release = releaseRow(row.change_id);
    const results = JSON.parse(row.results_json);
    const sourceReceipts = JSON.parse(row.source_receipts_json);
    return {
      handoffId: row.handoff_id, tag: release.tag, baselineTag: release.baseline_tag, url: release.url,
      checklist: JSON.parse(row.checklist_json).map(item => ({ ...item, ...results[item.id] })),
      checksVersion: row.checks_version, ...taskReceipt(row),
      ...(sourceReceipts.length && { sourceReceipts }),
      recoveredFromArchive: store.getHandoff(row.handoff_id)?.snapshot?.recoveredFromArchive === true,
    };
  }

  function getGitHubUpgradeChecklist({ handoffId } = {}) {
    requireOwner();
    return taskView(taskRow(handoffId));
  }

  function saveGitHubUpgradeCheck({ handoffId, itemId, result, checksVersion } = {}) {
    requireOwner();
    if (!['pending', 'passed', 'failed'].includes(result) || !Number.isSafeInteger(checksVersion)) throw new Error('github-upgrade-check-invalid');
    return store.transaction(() => {
      const row = taskRow(handoffId);
      if (!JSON.parse(row.checklist_json).some(item => item.id === itemId)) throw new Error('github-upgrade-check-invalid');
      const results = JSON.parse(row.results_json);
      if ((results[itemId]?.result ?? 'pending') === result) return taskView(row);
      if (row.checks_version !== checksVersion) throw new Error('github-upgrade-checks-changed');
      const recordedAt = new Date().toISOString();
      if (result === 'pending') delete results[itemId];
      else results[itemId] = { result, recordedAt };
      store.db.prepare(`UPDATE workbench_github_upgrade_tasks
        SET results_json=?,checks_version=checks_version+1,checks_updated_at=? WHERE handoff_id=?`)
        .run(JSON.stringify(results), recordedAt, handoffId);
      return taskView(taskRow(handoffId));
    });
  }

  function decideGitHubUpgradeChecklist({ handoffId, decision, reason = '' } = {}) {
    requireOwner();
    if (!['accepted', 'returned'].includes(decision) || typeof reason !== 'string' || reason.length > 500
      || (decision === 'accepted' ? reason !== '' : !reason.trim())) throw new Error('github-upgrade-decision-invalid');
    return store.transaction(() => {
      const row = taskRow(handoffId);
      const note = decision === 'returned' ? reason.trim() : null;
      if (row.decision) {
        if (row.decision !== decision || row.decision_reason !== note) throw new Error('github-upgrade-already-decided');
        return taskView(row);
      }
      store.db.prepare(`UPDATE workbench_github_upgrade_tasks SET decision=?,decided_at=?,decision_reason=? WHERE handoff_id=?`)
        .run(decision, new Date().toISOString(), note, handoffId);
      return taskView(taskRow(handoffId));
    });
  }

  return { listGitHubUpgradeReleases, refreshGitHubUpgradeRelease, createGitHubUpgradeHandoff, getGitHubUpgradeChecklist,
    saveGitHubUpgradeCheck, decideGitHubUpgradeChecklist };
}
