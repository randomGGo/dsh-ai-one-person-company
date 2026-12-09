import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createUnassignedTargetHandoffService } from '../src/host/unassigned-target-handoff.mjs';
import { DEFAULT_PROJECT_MANAGER_AGENT_ID } from '../src/shared/default-organization.mjs';
import { GITHUB_UPGRADE_CHECKLIST } from '../src/host/github-upgrade.mjs';
import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { createArchiveRecoveryWorkspace } from '../src/host/archive-recovery-workspace.mjs';
import { WorkbenchRecoveryAdapter } from '../src/host/recovery/workbench-recovery-adapter.mjs';
import { OPERATIONS_SCHEMA } from '../src/host/operations-workspace.mjs';
import { GITHUB_PROJECT_OBSERVATIONS_SCHEMA } from '../src/host/github-project-observations.mjs';

const resources = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-workbench-recovery-'));
  const store = new WorkbenchStore(dir);
  resources.push({ dir, store });
  return store;
}
function pendingReviewRecord(id, status = 'pending_review', { complete = true, references = [] } = {}) {
  return { type: 'task:pending-checkpoint', id, updatedAt: '', value: {
    originalTaskId: id, goal: '合成审核任务', cardId: null, createdAt: '2026-12-01T00:00:00.000Z',
    sourceStatus: 'completed', sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64),
    reason: '档案来源待本机审核', sourceEvidence: {
      sourceState: { kind: 'review', status }, execution: { status: complete ? 'completed' : 'failed',
        summary: complete ? '成果摘要' : '', result: complete ? { summary: '成果摘要', metrics: [{ id: 'metric', value: 42 }] } : null },
      review: { status, resultSummary: '审核摘要', resultDigest: 'b'.repeat(64), risk: status === 'pending_review' ? 'ordinary' : 'important', rationale: '复核合成输入' },
      checkpoint: { evidenceRefs: references.map(item => item.path) }, deliverables: references,
    },
  } };
}
function stoppedCheckpointRecord(id, cardId, { status = 'interrupted', references = [], createdAt = '2026-12-01T00:00:00.000Z' } = {}) {
  return { type: 'task:pending-checkpoint', id, updatedAt: '', value: {
    originalTaskId: id, goal: '合成断点续作任务', cardId, createdAt, sourceStatus: status,
    sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64), reason: '档案来源断点待核对',
    sourceEvidence: { sourceState: { kind: 'checkpoint', status: 'in_progress' },
      execution: { status }, checkpoint: { stage: '已保存到阶段二', progress: '已完成两个合成步骤', nextStep: '继续第三个合成步骤', evidenceRefs: references.map(item => item.path) },
      deliverables: references },
  } };
}
afterEach(() => {
  for (const { dir, store } of resources.splice(0)) {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('WorkbenchRecoveryAdapter', () => {
  it('writes and restores a checked manifest through two isolated archive workspace bindings', async () => {
    const source = fixture();
    const target = fixture();
    const sourceDir = path.dirname(source.databasePath);
    const targetDir = path.dirname(target.databasePath);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-portable-archive-'));
    resources.push({ dir: root });
    const note = '00-入口/示例.md';
    fs.mkdirSync(path.dirname(path.join(root, note)), { recursive: true });
    fs.writeFileSync(path.join(root, note), '# synthetic archive');
    const srcArchive = createArchiveWorkspace({ store: source, stateDir: sourceDir });
    const dstArchive = createArchiveWorkspace({ store: target, stateDir: targetDir });
    const src = createArchiveRecoveryWorkspace({ store: source, archiveWorkspace: srcArchive, requireOwner() {}, autoUpdate: false });
    const dst = createArchiveRecoveryWorkspace({ store: target, archiveWorkspace: dstArchive, requireOwner() {}, autoUpdate: false });
    const a = await srcArchive.bindArchiveLocation(root);
    const b = await dstArchive.bindArchiveLocation(root);
    const at = '2026-12-01T08:00:00.000Z';
    source.db.prepare("INSERT INTO workbench_cards(id,title,description,created_at,updated_at) VALUES('archive-roundtrip','合成项目','',?,?)").run(at, at);
    await srcArchive.saveCardArchiveLink('archive-roundtrip', note, a.bindingId);
    const scopes = ['projects', 'archive-references'];
    const saved = await src.actions.backupArchiveRecovery({ bindingId: a.bindingId, scopes });
    const input = { bindingId: b.bindingId, mode: 'incremental', scopes, confirmed: true };
    await expect(dst.actions.restoreArchiveRecovery({ ...input, fingerprint: 'outdated' })).rejects.toThrow('archive-recovery-manifest-changed');
    const recovered = await dst.actions.restoreArchiveRecovery({ ...input, fingerprint: saved.manifest.fingerprint });
    expect(recovered).toMatchObject({ imported: 2, conflicts: [] });
    expect(await dstArchive.listCardArchiveLinks('archive-roundtrip')).toEqual([
      expect.objectContaining({ relativePath: note }),
    ]);
    await Promise.all([src.close(), dst.close()]);
  });

  it('counts an unchanged second archive import as kept local instead of imported again', async () => {
    const source = fixture();
    const target = fixture();
    const archive = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-repeat-archive-'));
    resources.push({ dir: archive });
    const sourceArchive = createArchiveWorkspace({ store: source, stateDir: path.dirname(source.databasePath), discoveryRoots: [] });
    const targetArchive = createArchiveWorkspace({ store: target, stateDir: path.dirname(target.databasePath), discoveryRoots: [] });
    const sourceRecovery = createArchiveRecoveryWorkspace({ store: source, archiveWorkspace: sourceArchive, requireOwner() {}, autoUpdate: false });
    const targetRecovery = createArchiveRecoveryWorkspace({ store: target, archiveWorkspace: targetArchive, requireOwner() {}, autoUpdate: false });
    try {
      const at = '2026-12-01T00:00:00.000Z';
      const agent = await source.createAgent({ name: '合成未决 Agent' });
      source.db.prepare(`INSERT INTO workbench_handoffs(id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,execution_status,created_at)
        VALUES('handoff-repeat','request-repeat','sig','重复导入合成任务',NULL,?,'{}','pending_execution_adapter','running',?)`).run(agent.id, at);
      const sourceBinding = await sourceArchive.bindArchiveLocation(archive);
      const targetBinding = await targetArchive.bindArchiveLocation(archive);
      const scopes = ['tasks'];
      const backed = await sourceRecovery.actions.backupArchiveRecovery({ bindingId: sourceBinding.bindingId, scopes });
      const input = { bindingId: targetBinding.bindingId, scopes, mode: 'incremental', confirmed: true,
        fingerprint: backed.manifest.fingerprint };

      expect(await targetRecovery.actions.restoreArchiveRecovery(input)).toMatchObject({ imported: 1, keptLocal: 0 });
      expect(await targetRecovery.actions.restoreArchiveRecovery(input)).toMatchObject({ imported: 0, keptLocal: 1, conflicts: [] });
      expect((await targetRecovery.actions.listArchiveRecoveryEvidence({ bindingId: targetBinding.bindingId })).tasks).toHaveLength(1);
      expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);
    } finally {
      await sourceRecovery.close(); await targetRecovery.close();
    }
  });

  it('round-trips stable card, progress, metric and agent IDs with original timestamps', async () => {
    const source = fixture();
    const target = fixture();
    const at = '2026-12-01T08:00:00.000Z';
    source.db.prepare("INSERT INTO positions(id,name,description,is_template,created_at,updated_at) VALUES('pos-s','示例岗位','配置',0,?,?)").run(at, at);
    source.db.prepare("INSERT INTO skills(id,name,description,is_template,created_at,updated_at) VALUES('skill-s','示例技能','配置',0,?,?)").run(at, at);
    source.db.prepare("INSERT INTO agents(id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at) VALUES('agent-s','示例 Agent','配置','项目甲','pos-s',NULL,NULL,'enabled',?,?)").run(at, at);
    source.db.prepare("INSERT INTO agent_skills(agent_id,skill_id,seq) VALUES('agent-s','skill-s',0)").run();
    source.db.prepare("INSERT INTO workbench_cards(id,title,project_name,group_name,responsible_agent_id,description,created_at,updated_at,deleted_at,archived_at) VALUES('card-s','示例卡','项目甲',NULL,'agent-s','合成数据',?,?,NULL,NULL)").run(at, at);
    source.db.prepare("INSERT INTO workbench_project_progress(project_name,check_date,last_progress_date,last_progress_note,business_status,status_reason,updated_at) VALUES('项目甲',NULL,NULL,'合成进展','normal','',?)").run(at);
    source.db.prepare("INSERT INTO workbench_metrics(id,card_id,name,value,unit,period,source,source_label,updated_at) VALUES('metric-s','card-s','示例指标',1,'件','今天','manual','合成',?)").run(at);

    const sourceAdapter = new WorkbenchRecoveryAdapter(source);
    const records = await sourceAdapter.listRecords(['projects', 'agents']);
    const result = await new WorkbenchRecoveryAdapter(target).applyRecords({ mode: 'overwrite', scopes: ['projects', 'agents'], records, confirmed: true });

    expect(result.imported).toBe(6);
    expect(target.db.prepare("SELECT id,created_at,updated_at FROM workbench_cards WHERE id='card-s'").get()).toEqual({ id: 'card-s', created_at: at, updated_at: at });
    expect(target.db.prepare("SELECT project_name,last_progress_note,updated_at FROM workbench_project_progress").get()).toEqual({ project_name: '项目甲', last_progress_note: '合成进展', updated_at: at });
    expect(target.db.prepare("SELECT id,value,updated_at FROM workbench_metrics").get()).toEqual({ id: 'metric-s', value: 1, updated_at: at });
    expect(target.db.prepare("SELECT id,status FROM agents").get()).toEqual({ id: 'agent-s', status: 'disabled' });
    expect(target.db.prepare("SELECT agent_id,skill_id,seq FROM agent_skills").get()).toEqual({ agent_id: 'agent-s', skill_id: 'skill-s', seq: 0 });
  });

  it('keeps existing Agent skills when a legacy profile omits the skills field', async () => {
    const target = fixture();
    const at = '2026-12-01T08:00:00.000Z';
    const fromArchive = '2026-12-02T08:00:00.000Z';
    target.db.prepare("INSERT INTO skills(id,name,description,is_template,created_at,updated_at) VALUES('skill-local','本机技能','',0,?,?)").run(at, at);
    target.db.prepare("INSERT INTO agents(id,name,description,status,created_at,updated_at) VALUES('agent-local','本机 Agent','','enabled',?,?)").run(at, at);
    target.db.prepare("INSERT INTO agent_skills(agent_id,skill_id,seq) VALUES('agent-local','skill-local',0)").run();
    const adapter = new WorkbenchRecoveryAdapter(target);
    const apply = async (fields, updatedAt = fromArchive) => {
      const expectedLocal = await adapter.listRecords(['agents']);
      const original = expectedLocal.find(item => item.type === 'agent:profile');
      const { skills, ...value } = original.value;
      return adapter.applyRecords({ mode: 'overwrite', scopes: ['agents'], expectedLocal, confirmed: true,
        records: [{ ...original, updatedAt, value: { ...value, name: '档案 Agent', updated_at: updatedAt, ...fields } }] });
    };
    const localSkills = () => target.db.prepare("SELECT skill_id FROM agent_skills WHERE agent_id='agent-local'").all();
    expect(await apply({})).toMatchObject({ imported: 1, conflicts: [] });
    expect(target.db.prepare("SELECT name,updated_at FROM agents WHERE id='agent-local'").get())
      .toEqual({ name: '档案 Agent', updated_at: fromArchive });
    expect(localSkills()).toEqual([{ skill_id: 'skill-local' }]);
    expect(await apply({ skills: null })).toMatchObject({ imported: 0, conflicts: [expect.any(Object)] });
    expect(localSkills()).toEqual([{ skill_id: 'skill-local' }]);
    expect(await apply({ skills: [] }, '2026-12-03T08:00:00.000Z')).toMatchObject({ imported: 1, conflicts: [] });
    expect(localSkills()).toEqual([]);
  });

  it('restores an untouched goal under its original ID and leaves it idle', async () => {
    const source = fixture();
    const target = fixture();
    const draft = source.saveUnassignedTarget({ requestId: randomUUID(), goal: '整理合成会议记录' });
    source.saveUnassignedTarget({ requestId: randomUUID(), goal: 'password=synthetic-secret-value' });
    const records = await new WorkbenchRecoveryAdapter(source).listRecords(['tasks']);
    expect(records).toEqual([expect.objectContaining({ type: 'task:draft-target', id: draft.id })]);
    const adapter = new WorkbenchRecoveryAdapter(target);
    const input = { mode: 'incremental', scopes: ['tasks'], records, confirmed: true };
    expect(await adapter.applyRecords(input)).toMatchObject({ imported: 1, conflicts: [] });
    expect(target.getUnassignedTarget(draft.id)).toEqual(draft);
    expect((await adapter.applyRecords({ ...input, expectedLocal: records })).imported).toBe(0);
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM workbench_execution_queue").get().n).toBe(0);
  });

  it('stores unresolved ordinary-task evidence by archive binding without recreating a handoff or queue row', async () => {
    const source = fixture();
    const target = fixture();
    const at = '2026-12-01T00:00:00.000Z';
    source.db.prepare("INSERT INTO agents(id,name,description,created_at,updated_at,status) VALUES('agent-pending','待核对测试','',?,?, 'disabled')").run(at, at);
    source.db.prepare(`INSERT INTO workbench_handoffs(id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,execution_status,created_at)
      VALUES('handoff-pending','request-pending','sig','合成来源任务',NULL,'agent-pending','{}','pending_execution_adapter','running',?)`).run(at);
    const pending = (await new WorkbenchRecoveryAdapter(source).listRecords(['tasks']))[0];
    const adapter = new WorkbenchRecoveryAdapter(target);
    const first = await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [pending], confirmed: true,
      archiveBindingId: 'binding-one', sourceManifestDigest: '1'.repeat(64) });
    expect(first).toMatchObject({ imported: 1, conflicts: [expect.objectContaining({ type: 'task:pending-checkpoint' })] });
    expect(await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [pending], confirmed: true,
      archiveBindingId: 'binding-one', sourceManifestDigest: '1'.repeat(64) }))
      .toMatchObject({ imported: 0, keptLocal: 1, conflicts: [] });
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM workbench_handoffs WHERE id='handoff-pending'").get().n).toBe(0);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);
    expect(adapter.listRecoveryEvidence('binding-one').tasks).toEqual([expect.objectContaining({
      id: 'handoff-pending', sourceStatus: 'running', goal: '合成来源任务', sourceBindingId: 'binding-one', sourceManifestDigest: '1'.repeat(64),
    })]);
    const portable = (await adapter.listRecords(['tasks'])).find((item) => item.type === 'task:recovery-evidence');
    const secondTarget = fixture();
    const secondAdapter = new WorkbenchRecoveryAdapter(secondTarget);
    const portableInput = { mode: 'incremental', scopes: ['tasks'], records: [portable], confirmed: true,
      archiveBindingId: 'binding-two', sourceManifestDigest: '2'.repeat(64) };
    await secondAdapter.applyRecords(portableInput);
    expect(await secondAdapter.applyRecords(portableInput)).toMatchObject({ imported: 0, keptLocal: 1, conflicts: [] });
    expect(secondAdapter.listRecoveryEvidence('binding-two').tasks[0]).toMatchObject({
      id: 'handoff-pending', sourceBindingId: 'binding-one', sourceManifestDigest: '1'.repeat(64),
    });
  });

  it('preserves the chosen GitHub observation through the original task and two archive transfers', async () => {
    const source = fixture();
    const first = fixture();
    const second = fixture();
    ensureDefaultOrganization(source);
    const handoffs = createUnassignedTargetHandoffService(source);
    const card = source.saveCard({ title: '合成发行复盘', projectName: '合成发行复盘', responsibleAgentId: DEFAULT_PROJECT_MANAGER_AGENT_ID });
    const target = source.saveUnassignedTarget({ requestId: randomUUID(), goal: '复盘合成仓库发行' });
    source.updateUnassignedTargetCard({ targetId: target.id, cardId: card.id, expectedCardId: null });
    const root = handoffs.create(target.id);
    const plan = source.createHandoff({ requestId: randomUUID(), cardId: card.id, agentId: DEFAULT_PROJECT_MANAGER_AGENT_ID, goal: '拟定方案' });
    const selected = { id: randomUUID(), metric: 'releases', capturedAt: '2026-12-08T09:00:00.000Z' };
    const later = { id: randomUUID(), metric: 'releases', capturedAt: '2026-12-08T09:30:00.000Z' };
    const repository = 'synthetic/review';
    const scope = { operating: { cardId: card.id, capability: 'github', source: repository,
      githubSource: { repository, observationIds: [selected.id] }, evidence: [selected, later] } };
    source.db.prepare(`INSERT INTO workbench_ceo_goal_plans(target_id,target_revision,handoff_id,clarification,scope_json)
      VALUES(?,0,?,'',?)`).run(target.id, plan.id, JSON.stringify(scope));

    const sourceAdapter = new WorkbenchRecoveryAdapter(source);
    const records = await sourceAdapter.listRecords(['tasks']);
    const expected = { repository, observations: [selected] };
    for (const id of [root.id, target.id]) {
      expect(records.find(record => record.id === id).value.sourceEvidence.githubObservations).toEqual(expected);
    }
    expect(records.find(record => record.id === plan.id).value.sourceEvidence.githubObservations).toBeUndefined();
    const transfer = (adapter, binding, records) => adapter.applyRecords({
      mode: 'incremental', scopes: ['tasks'], records, confirmed: true, archiveBindingId: binding, sourceManifestDigest: 'a'.repeat(64),
    });
    const firstAdapter = new WorkbenchRecoveryAdapter(first);
    await transfer(firstAdapter, 'first-binding', records);
    const secondAdapter = new WorkbenchRecoveryAdapter(second);
    const portable = await firstAdapter.listRecords(['tasks']);
    await transfer(secondAdapter, 'second-binding', portable);
    expect((await transfer(secondAdapter, 'second-binding', portable)).imported).toBe(0);
    for (const id of [root.id, target.id]) {
      const result = await secondAdapter.readRecoveryTaskEvidence('second-binding', { taskId: id });
      expect(result.sourceEvidence.githubObservations).toEqual(expected);
    }
    expect(second.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);

    scope.operating.cardId = randomUUID();
    source.db.prepare('UPDATE workbench_ceo_goal_plans SET scope_json=? WHERE target_id=?').run(JSON.stringify(scope), target.id);
    const wrongProject = await sourceAdapter.listRecords(['tasks']);
    expect(wrongProject.find(record => record.id === root.id).value.sourceEvidence.githubObservations).toBeUndefined();
  });

  it('preserves source-only review, result, and relative deliverable evidence for lookup by original task ID', async () => {
    const source = fixture();
    const target = fixture();
    const at = '2026-12-01T00:00:00.000Z';
    source.db.prepare("INSERT INTO agents(id,name,description,created_at,updated_at,status) VALUES('agent-evidence','证据测试','',?,?, 'disabled')").run(at, at);
    source.db.prepare(`INSERT INTO workbench_handoffs(id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,execution_status,execution_result_json,execution_completed_at,created_at)
      VALUES('handoff-evidence','request-evidence','sig','整理合成验收材料',NULL,'agent-evidence','{}','pending_execution_adapter','completed',?,?,?)`)
      .run(JSON.stringify({ summary: '原任务最后成果摘要', metrics: [{ id: 'metric-private', value: '不应进入摘要投影' }] }), at, at);
    source.db.prepare(`INSERT INTO workbench_review_requests(id,handoff_id,session_id,result_digest,result_summary,risk,rationale,authorization_ref,status,created_at,decided_at,decided_by,reason)
      VALUES('review-evidence','handoff-evidence','secret-session',?,'来源验收摘要','important','来源依据','secret-authorization','accepted',?,?,'owner','来源签收说明')`)
      .run('a'.repeat(64), at, at);
    source.db.exec('CREATE TABLE workbench_context_governance(handoff_id TEXT PRIMARY KEY,version INTEGER NOT NULL,checkpoint_json TEXT NOT NULL,updated_at TEXT NOT NULL) STRICT');
    source.db.prepare('INSERT INTO workbench_context_governance VALUES(?,?,?,?)').run('handoff-evidence', 3, JSON.stringify({
      stage: '验收复核', progress: '已核对合成成果', nextStep: '人工确认来源证据', blockers: ['缺少本机复核'],
      evidenceRefs: ['成果/验收.md', 'dsh-session:private-session', 'C:\\Users\\old\\private.txt'],
      savedBy: { sessionId: 'private-session' }, runtimeSessions: [{ sessionId: 'private-session' }],
    }), at);
    source.db.exec(`CREATE TABLE IF NOT EXISTS workbench_workflow_delivery_snapshots(id TEXT PRIMARY KEY,source_handoff_id TEXT NOT NULL,binding_json TEXT NOT NULL,files_json TEXT NOT NULL) STRICT`);
    source.db.prepare('INSERT INTO workbench_workflow_delivery_snapshots VALUES(?,?,?,?)').run('snapshot-evidence','handoff-evidence',
      JSON.stringify(['old-session','old-request']), JSON.stringify([{ path: '成果/验收.md', digest: 'b'.repeat(64), status: 'verified', preview: '不得迁移正文' },
        { path: 'C:\\Users\\old\\secret.txt', digest: 'c'.repeat(64), status: 'verified', preview: 'absolute path' }]));

    const record = (await new WorkbenchRecoveryAdapter(source).listRecords(['tasks']))[0];
    expect(record.value.sourceEvidence).toMatchObject({
      execution: { status: 'completed', summary: '原任务最后成果摘要' },
      sourceState: { kind: 'review', status: 'accepted' },
      checkpoint: { stage: '验收复核', progress: '已核对合成成果', nextStep: '人工确认来源证据', blockers: ['缺少本机复核'], evidenceRefs: ['成果/验收.md'] },
      review: { status: 'accepted', resultSummary: '来源验收摘要', risk: 'important', reason: '来源签收说明' },
      deliverables: [{ path: '成果/验收.md', digest: 'b'.repeat(64), status: 'verified' }],
    });
    expect(JSON.stringify(record.value.sourceEvidence)).not.toContain('secret-session');
    expect(JSON.stringify(record.value.sourceEvidence)).not.toContain('secret-authorization');
    expect(JSON.stringify(record.value.sourceEvidence)).not.toContain('不得迁移正文');
    expect(JSON.stringify(record.value.sourceEvidence)).not.toContain('C:\\\\Users');
    expect(JSON.stringify(record.value.sourceEvidence)).not.toContain('private-session');

    const adapter = new WorkbenchRecoveryAdapter(target);
    await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [record], confirmed: true,
      archiveBindingId: 'binding-evidence', sourceManifestDigest: 'd'.repeat(64) });
    const detail = await adapter.readRecoveryTaskEvidence('binding-evidence', { taskId: 'handoff-evidence', sourceBindingId: 'binding-evidence', sourceManifestDigest: 'd'.repeat(64) });
    expect(detail).toMatchObject({ id: 'handoff-evidence', sourceOnly: true, sourceStatus: 'completed',
      sourceEvidence: { review: { status: 'accepted' }, execution: { summary: '原任务最后成果摘要' } } });
    expect(await adapter.readRecoveryTaskEvidence('binding-evidence', { taskId: 'unknown-task', sourceBindingId: 'binding-evidence', sourceManifestDigest: 'd'.repeat(64) })).toBeNull();
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_review_requests').get().n).toBe(0);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);
  });

  it('adds the source evidence column to an existing recovery table without losing saved task IDs', async () => {
    const store = fixture();
    store.db.exec(`CREATE TABLE workbench_archive_recovery_pending_tasks (
      recovered_into_binding_id TEXT NOT NULL, source_binding_id TEXT NOT NULL,
      source_manifest_digest TEXT NOT NULL CHECK (length(source_manifest_digest)=64), source_task_id TEXT NOT NULL,
      source_status TEXT NOT NULL, goal TEXT NOT NULL, card_id TEXT, source_created_at TEXT NOT NULL,
      reason TEXT NOT NULL, imported_at TEXT NOT NULL,
      PRIMARY KEY(recovered_into_binding_id,source_binding_id,source_manifest_digest,source_task_id)
    ) STRICT`);
    store.db.prepare(`INSERT INTO workbench_archive_recovery_pending_tasks
      (recovered_into_binding_id,source_binding_id,source_manifest_digest,source_task_id,source_status,goal,card_id,source_created_at,reason,imported_at)
      VALUES('binding-old','source-old',?,'task-old','unknown','旧版本证据',NULL,'2026-12-01T00:00:00.000Z','需核对','2026-12-01T00:00:00.000Z')`).run('e'.repeat(64));

    const adapter = new WorkbenchRecoveryAdapter(store);
    expect(store.db.prepare('PRAGMA table_info(workbench_archive_recovery_pending_tasks)').all().map(column => column.name))
      .toContain('source_evidence_json');
    expect(await adapter.readRecoveryTaskEvidence('binding-old', { taskId: 'task-old', sourceBindingId: 'source-old', sourceManifestDigest: 'e'.repeat(64) })).toMatchObject({
      goal: '旧版本证据', sourceOnly: true, sourceEvidence: { execution: {}, review: {}, deliverables: [] },
    });
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_archive_recovery_pending_tasks').get().n).toBe(1);
  });

  it('uses the original ID for a separate local review and owner signoff without creating Workbench approval or execution state', async () => {
    const target = fixture();
    const adapter = new WorkbenchRecoveryAdapter(target);
    const source = pendingReviewRecord('handoff-local-review');
    await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [source], confirmed: true,
      archiveBindingId: 'binding-review', sourceManifestDigest: 'c'.repeat(64) });
    const tuple = { taskId: source.id, sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) };
    const detail = await adapter.readRecoveryTaskEvidence('binding-review', tuple);
    expect(detail).toMatchObject({ evidenceReady: true, sourceEvidence: { review: { status: 'pending_review' } } });
    await expect(adapter.recordRecoveryTaskReview({ recoveredIntoBindingId: 'binding-review', ...tuple,
      expectedEvidenceDigest: '0'.repeat(64), phase: 'review', decision: 'pass', reason: '合成复核通过', confirmed: true }))
      .rejects.toThrow('recovery-task-evidence-changed');
    const reviewed = await adapter.recordRecoveryTaskReview({ recoveredIntoBindingId: 'binding-review', ...tuple,
      expectedEvidenceDigest: detail.evidenceDigest, phase: 'review', decision: 'pass', reason: '合成复核通过', confirmed: true });
    expect(reviewed.localReview).toMatchObject({ reviewDecision: { phase: 'review', status: 'passed', reason: '合成复核通过' } });
    const signed = await adapter.recordRecoveryTaskReview({ recoveredIntoBindingId: 'binding-review', ...tuple,
      expectedEvidenceDigest: reviewed.evidenceDigest, phase: 'owner', decision: 'accept', reason: '合成 Owner 签收', confirmed: true });
    expect(signed.localReview).toMatchObject({
      reviewDecision: { status: 'passed', reason: '合成复核通过' },
      ownerDecision: { phase: 'owner', status: 'accepted', reason: '合成 Owner 签收' },
    });
    expect(await adapter.recordRecoveryTaskReview({ recoveredIntoBindingId: 'binding-review', ...tuple,
      expectedEvidenceDigest: signed.evidenceDigest, phase: 'owner', decision: 'accept', reason: '合成 Owner 签收', confirmed: true }))
      .toMatchObject({ localReview: { ownerDecision: { status: 'accepted' } } });

    const portable = (await adapter.listRecords(['tasks'])).find(item => item.type === 'task:recovery-evidence');
    expect(portable.value.sourceEvidence.review.status).toBe('pending_review');
    expect(portable.value.localReview).toBeUndefined();
    expect(portable.value.sourceReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'review', status: 'passed', reason: '合成复核通过' }),
      expect.objectContaining({ phase: 'owner', status: 'accepted', reason: '合成 Owner 签收' }),
    ]));
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_review_requests').get().n).toBe(0);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_handoffs').get().n).toBe(0);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);

    const nextDevice = fixture();
    const nextAdapter = new WorkbenchRecoveryAdapter(nextDevice);
    await nextAdapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [portable], confirmed: true,
      archiveBindingId: 'binding-next', sourceManifestDigest: 'e'.repeat(64) });
    const imported = await nextAdapter.readRecoveryTaskEvidence('binding-next', tuple);
    expect(imported.localReview).toBeNull();
    expect(imported.importedHistory).toHaveLength(2);
    expect(imported.importedHistory.map(item => item.status)).toEqual(['passed','accepted']);
    expect(nextDevice.db.prepare('SELECT COUNT(*) AS n FROM workbench_review_requests').get().n).toBe(0);

    const repeated = await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [source], confirmed: true,
      archiveBindingId: 'binding-review', sourceManifestDigest: 'c'.repeat(64) });
    expect(repeated).toMatchObject({ imported: 0, keptLocal: 1, conflicts: [] });
    expect((await adapter.readRecoveryTaskEvidence('binding-review', tuple)).localReview.ownerDecision.status).toBe('accepted');
    expect((await adapter.readRecoveryTaskEvidence('binding-review', tuple)).importedHistory).toHaveLength(0);

    const addedReceipt = { phase: 'review', status: 'passed', evidenceDigest: 'f'.repeat(64), resultDigest: 'b'.repeat(64),
      resultSummary: '新增来源回执', decidedAt: '2026-12-03T00:00:00.000Z', reason: '合成新增历史' };
    const withReceipt = { ...source, value: { ...source.value, sourceReceipts: [addedReceipt] } };
    expect(await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [withReceipt], confirmed: true,
      archiveBindingId: 'binding-review', sourceManifestDigest: 'c'.repeat(64) }))
      .toMatchObject({ imported: 1, keptLocal: 0, conflicts: [expect.objectContaining({ type: 'task:pending-checkpoint' })] });
    const afterReceipt = await adapter.readRecoveryTaskEvidence('binding-review', tuple);
    expect(afterReceipt.localReview.ownerDecision.status).toBe('accepted');
    expect(afterReceipt.importedHistory).toEqual([expect.objectContaining({ reason: '合成新增历史' })]);
    expect(await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [withReceipt], confirmed: true,
      archiveBindingId: 'binding-review', sourceManifestDigest: 'c'.repeat(64) }))
      .toMatchObject({ imported: 0, keptLocal: 1, conflicts: [] });
  });

  it('blocks pass and signoff when result content is incomplete or current archive references do not match', async () => {
    const target = fixture();
    const adapter = new WorkbenchRecoveryAdapter(target, { archiveWorkspace: {
      async readArchiveDocument(relativePath, _reader, bindingId) {
        if (bindingId !== 'binding-evidence') throw new Error('binding-changed');
        return { text: relativePath === '成果/相符.md' ? '合成文件' : '其他内容' };
      },
      async verifyArchiveRecoveryFileDigest(relativePath, bindingId) {
        if (bindingId !== 'binding-evidence') throw new Error('binding-changed');
        if (relativePath === '成果/相符.md') return createHash('sha256').update('合成文件').digest('hex');
        if (relativePath === '成果/二进制.pdf') return createHash('sha256').update('合成 PDF').digest('hex');
        return null;
      },
    } });
    const incomplete = pendingReviewRecord('handoff-incomplete', 'pending_user', { complete: false });
    const wrongRef = pendingReviewRecord('handoff-wrong-ref', 'pending_user', { references: [
      { path: '成果/相符.md', digest: createHash('sha256').update('错误内容').digest('hex'), status: 'verified' },
    ] });
    const noDigestRef = pendingReviewRecord('handoff-no-digest', 'pending_user', { references: [
      { path: '成果/无摘要.md', digest: null, status: 'verified' },
    ] });
    const validRef = pendingReviewRecord('handoff-valid-ref', 'pending_user', { references: [
      { path: '成果/相符.md', digest: createHash('sha256').update('合成文件').digest('hex'), status: 'verified' },
    ] });
    const validBinaryRef = pendingReviewRecord('handoff-valid-binary-ref', 'pending_user', { references: [
      { path: '成果/二进制.pdf', digest: createHash('sha256').update('合成 PDF').digest('hex'), status: 'verified' },
    ] });
    await adapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [incomplete, wrongRef, noDigestRef, validRef, validBinaryRef], confirmed: true,
      archiveBindingId: 'binding-evidence', sourceManifestDigest: 'd'.repeat(64) });
    for (const source of [incomplete, wrongRef, noDigestRef]) {
      const tuple = { taskId: source.id, sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) };
      const detail = await adapter.readRecoveryTaskEvidence('binding-evidence', tuple);
      expect(detail.evidenceReady).toBe(false);
      await expect(adapter.recordRecoveryTaskReview({ recoveredIntoBindingId: 'binding-evidence', ...tuple,
        expectedEvidenceDigest: detail.evidenceDigest, phase: 'owner', decision: 'accept', reason: '不应通过', confirmed: true }))
        .rejects.toThrow('recovery-task-evidence-incomplete');
    }
    const returned = await adapter.recordRecoveryTaskReview({ recoveredIntoBindingId: 'binding-evidence', taskId: incomplete.id,
      sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64),
      expectedEvidenceDigest: (await adapter.readRecoveryTaskEvidence('binding-evidence', { taskId: incomplete.id,
        sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) })).evidenceDigest,
      phase: 'owner', decision: 'reject', reason: '来源结果不完整', confirmed: true });
    expect(returned.localReview.ownerDecision.status).toBe('rejected');
    const validTuple = { taskId: validRef.id, sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) };
    const ready = await adapter.readRecoveryTaskEvidence('binding-evidence', validTuple);
    expect(ready.evidenceReady).toBe(true);
    const accepted = await adapter.recordRecoveryTaskReview({ recoveredIntoBindingId: 'binding-evidence', ...validTuple,
      expectedEvidenceDigest: ready.evidenceDigest, phase: 'owner', decision: 'accept', reason: '当前档案引用摘要匹配', confirmed: true });
    expect(accepted.localReview.ownerDecision.status).toBe('accepted');
    const binaryTuple = { taskId: validBinaryRef.id, sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) };
    expect((await adapter.readRecoveryTaskEvidence('binding-evidence', binaryTuple)).evidenceReady).toBe(true);
  });

  it('requires the current owner action boundary and keeps review retries idempotent', async () => {
    const store = fixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-recovery-review-archive-'));
    resources.push({ dir: root });
    const archiveWorkspace = createArchiveWorkspace({ store, stateDir: path.dirname(store.databasePath) });
    const binding = await archiveWorkspace.bindArchiveLocation(root);
    let isOwner = false;
    const workspace = createArchiveRecoveryWorkspace({ store, archiveWorkspace, autoUpdate: false,
      requireOwner() { if (!isOwner) throw new Error('owner-required'); } });
    const source = pendingReviewRecord('handoff-owner-boundary');
    await new WorkbenchRecoveryAdapter(store).applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [source], confirmed: true,
      archiveBindingId: binding.bindingId, sourceManifestDigest: 'f'.repeat(64) });
    const tuple = { bindingId: binding.bindingId, taskId: source.id, sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) };
    await expect(workspace.actions.readArchiveRecoveryEvidenceTask(tuple)).rejects.toThrow('owner-required');
    isOwner = true;
    const detail = await workspace.actions.readArchiveRecoveryEvidenceTask(tuple);
    const input = { ...tuple, expectedEvidenceDigest: detail.evidenceDigest, decision: 'pass', reason: '合成 owner 核对', confirmed: true };
    const first = await workspace.actions.reviewArchiveRecoveryTaskEvidence(input);
    const retry = await workspace.actions.reviewArchiveRecoveryTaskEvidence(input);
    expect(first.localReview.reviewDecision).toMatchObject({ status: 'passed', reason: '合成 owner 核对' });
    expect(retry.localReview.reviewDecision.decidedAt).toBe(first.localReview.reviewDecision.decidedAt);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_review_requests').get().n).toBe(0);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);
    await workspace.close();
  });

  it('creates only a stopped, verified recovery handoff and reopens the same source on retry', async () => {
    const store = fixture();
    const at = '2026-12-01T00:00:00.000Z';
    const taskId = randomUUID();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-recovery-continuation-archive-'));
    resources.push({ dir: root });
    const relativePath = '成果/阶段结果.md';
    fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(root, relativePath), '合成阶段结果', 'utf8');
    const fileDigest = createHash('sha256').update('合成阶段结果').digest('hex');
    const archiveWorkspace = createArchiveWorkspace({ store, stateDir: path.dirname(store.databasePath) });
    const binding = await archiveWorkspace.bindArchiveLocation(root);
    const workspace = createArchiveRecoveryWorkspace({ store, archiveWorkspace, autoUpdate: false, requireOwner() {} });
    store.db.prepare("INSERT INTO agents(id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at) VALUES('recovery-owner','合成负责人','合成','合成项目',NULL,NULL,NULL,'enabled',?,?)").run(at, at);
    store.db.prepare("INSERT INTO workbench_cards(id,title,project_name,group_name,responsible_agent_id,description,created_at,updated_at,deleted_at,archived_at) VALUES('recovery-card','合成项目卡','合成项目',NULL,'recovery-owner','',?,?,NULL,NULL)").run(at, at);
    const source = stoppedCheckpointRecord(taskId, 'recovery-card', { references: [{ path: relativePath, digest: fileDigest, status: 'verified' }] });
    await new WorkbenchRecoveryAdapter(store).applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [source], confirmed: true,
      archiveBindingId: binding.bindingId, sourceManifestDigest: 'f'.repeat(64) });
    const input = { bindingId: binding.bindingId, taskId, sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) };
    const detail = await workspace.actions.readArchiveRecoveryEvidenceTask(input);
    expect(detail).toMatchObject({ continuationReady: true, sourceStatus: 'interrupted' });
    await expect(workspace.actions.prepareArchiveRecoveryTaskContinuation({ bindingId: binding.bindingId, taskId,
      expectedEvidenceDigest: detail.evidenceDigest, sourceStoppedConfirmed: true }))
      .rejects.toThrow('recovery-task-continuation-input-invalid');
    await expect(workspace.actions.prepareArchiveRecoveryTaskContinuation({ ...input, expectedEvidenceDigest: detail.evidenceDigest,
      sourceStoppedConfirmed: false })).rejects.toThrow('recovery-task-continuation-confirmation-required');
    const recovered = await workspace.actions.prepareArchiveRecoveryTaskContinuation({ ...input, expectedEvidenceDigest: detail.evidenceDigest,
      sourceStoppedConfirmed: true });
    expect(recovered).toMatchObject({ id: taskId, cardId: 'recovery-card', agentId: 'recovery-owner', execution: { status: 'pending' },
      snapshot: { archiveRecovery: { sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64), evidenceDigest: detail.evidenceDigest,
        checkpoint: { stage: '已保存到阶段二', progress: '已完成两个合成步骤', nextStep: '继续第三个合成步骤',
          verifiedReferences: [{ path: relativePath, digest: fileDigest }] } } } });
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);
    expect(store.getNativeTextAuthorization(taskId)).toBeNull();

    store.db.prepare("UPDATE workbench_handoffs SET snapshot_json=json_remove(snapshot_json,'$.archiveRecovery.checkpoint.verifiedReferences') WHERE id=?").run(taskId);
    store.db.prepare("UPDATE workbench_cards SET responsible_agent_id='changed-owner' WHERE id='recovery-card'").run();
    const retry = await workspace.actions.prepareArchiveRecoveryTaskContinuation({ ...input, expectedEvidenceDigest: detail.evidenceDigest,
      sourceStoppedConfirmed: true });
    expect(retry.id).toBe(taskId);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_handoffs WHERE id=?').get(taskId).n).toBe(1);

    fs.writeFileSync(path.join(root, relativePath), '被替换的合成结果', 'utf8');
    const changedArchive = await workspace.actions.readArchiveRecoveryEvidenceTask(input);
    expect(changedArchive.continuationReady).toBe(false);
    await expect(workspace.actions.prepareArchiveRecoveryTaskContinuation({ ...input, expectedEvidenceDigest: detail.evidenceDigest,
      sourceStoppedConfirmed: true })).rejects.toThrow('recovery-task-continuation-evidence-incomplete');
    await workspace.close();
  });

  it('keeps ambiguous, running, signed-off, or incomplete checkpoints evidence-only', async () => {
    const store = fixture();
    const at = '2026-12-01T00:00:00.000Z';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-recovery-continuation-gates-'));
    resources.push({ dir: root });
    const archiveWorkspace = createArchiveWorkspace({ store, stateDir: path.dirname(store.databasePath) });
    const binding = await archiveWorkspace.bindArchiveLocation(root);
    const workspace = createArchiveRecoveryWorkspace({ store, archiveWorkspace, autoUpdate: false, requireOwner() {} });
    store.db.prepare("INSERT INTO agents(id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at) VALUES('recovery-owner','合成负责人','合成','合成项目',NULL,NULL,NULL,'enabled',?,?)").run(at, at);
    store.db.prepare("INSERT INTO workbench_cards(id,title,project_name,group_name,responsible_agent_id,description,created_at,updated_at,deleted_at,archived_at) VALUES('recovery-card','合成项目卡','合成项目',NULL,'recovery-owner','',?,?,NULL,NULL)").run(at, at);
    const running = stoppedCheckpointRecord(randomUUID(), 'recovery-card', { status: 'running' });
    const incomplete = stoppedCheckpointRecord(randomUUID(), 'recovery-card');
    incomplete.value.sourceEvidence.checkpoint.nextStep = '';
    const signedOff = stoppedCheckpointRecord(randomUUID(), 'recovery-card');
    signedOff.value.sourceEvidence.review = { status: 'accepted' };
    const invalidDate = stoppedCheckpointRecord(randomUUID(), 'recovery-card', { createdAt: 'unknown-time' });
    const awaitingReview = stoppedCheckpointRecord(randomUUID(), 'recovery-card');
    awaitingReview.value.sourceEvidence.review = { status: 'pending_review' };
    const archived = stoppedCheckpointRecord(randomUUID(), 'recovery-card');
    archived.value.sourceEvidence.sourceState = { kind: 'checkpoint', status: 'archived' };
    const sources = [running, incomplete, signedOff, invalidDate, awaitingReview, archived];
    await new WorkbenchRecoveryAdapter(store).applyRecords({ mode: 'incremental', scopes: ['tasks'], records: sources, confirmed: true,
      archiveBindingId: binding.bindingId, sourceManifestDigest: 'f'.repeat(64) });
    for (const source of sources) {
      const input = { bindingId: binding.bindingId, taskId: source.id, sourceBindingId: 'source-binding', sourceManifestDigest: 'a'.repeat(64) };
      const detail = await workspace.actions.readArchiveRecoveryEvidenceTask(input);
      expect(detail.continuationReady).toBe(false);
      await expect(workspace.actions.prepareArchiveRecoveryTaskContinuation({ ...input, expectedEvidenceDigest: detail.evidenceDigest,
        sourceStoppedConfirmed: true })).rejects.toThrow('recovery-task-continuation-evidence-incomplete');
    }
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM workbench_handoffs').get().n).toBe(0);
    await workspace.close();
  });

  it('imports versioned Agent instructions only into an inactive review draft', async () => {
    const source = fixture();
    const target = fixture();
    const at = '2026-12-01T00:00:00.000Z';
    const agentId = 'agent-instructions';
    const addVersion = (store, name, instructions, versionId) => {
      store.db.prepare('INSERT INTO agents(id,name,description,created_at,updated_at,status) VALUES(?,?,?,?,?,?)')
        .run(agentId, name, '合成描述', at, at, 'disabled');
      const versionPath = `agent-profiles/${agentId}/${versionId}.md`;
      const profileDir = path.join(path.dirname(store.databasePath), 'agent-profiles', agentId);
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, `${versionId}.md`), instructions, 'utf8');
      store.db.prepare(`INSERT INTO workbench_agent_profile_versions(version_id,agent_id,version_number,config_json,instructions_relative_path,instructions_sha256,owner_source,created_at)
        VALUES(?,?,1,?,?,?,'owner-create-update',?)`).run(versionId, agentId,
        JSON.stringify({ name, description: '合成描述', deliverables: '', color: null, positionId: null, skillIds: [] }),
        versionPath, createHash('sha256').update(instructions).digest('hex'), at);
    };
    const sourceVersionId = randomUUID();
    const targetVersionId = randomUUID();
    const sourceText = '仅提供建议，需要用户逐项确认。';
    const targetText = '本机当前配置文本。';
    addVersion(source, '合成 Agent', sourceText, sourceVersionId);
    addVersion(target, '合成 Agent', targetText, targetVersionId);
    const sourceAdapter = new WorkbenchRecoveryAdapter(source);
    expect((await sourceAdapter.listRecords(['agents'])).some(item => item.type === 'agent:instruction-draft')).toBe(false);
    const draft = (await sourceAdapter.listRecords(['agent-instructions'])).find((item) => item.type === 'agent:instruction-draft');
    expect(draft.value.instructions).toBe(sourceText);
    const targetAdapter = new WorkbenchRecoveryAdapter(target);
    const result = await targetAdapter.applyRecords({ mode: 'incremental', scopes: ['agent-instructions'], records: [draft], confirmed: true,
      archiveBindingId: 'binding-agent', sourceManifestDigest: 'a'.repeat(64) });
    expect(result).toMatchObject({ imported: 1, conflicts: [expect.objectContaining({ type: 'agent:instruction-draft' })] });
    expect(result.conflicts[0].reason).toContain('不会写入或启用');
    expect(target.getAgentProfileVersion(agentId, targetVersionId).instructions).toBe(targetText);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_agent_profile_versions WHERE agent_id=?').get(agentId).n).toBe(1);
    expect(targetAdapter.listRecoveryEvidence('binding-agent').agentInstructions).toEqual([expect.objectContaining({
      agentId, sourceAgentName: '合成 Agent', instructions: sourceText,
    })]);
    expect(await targetAdapter.applyRecords({ mode: 'incremental', scopes: ['agent-instructions'], records: [draft], confirmed: true,
      archiveBindingId: 'binding-agent', sourceManifestDigest: 'a'.repeat(64) }))
      .toMatchObject({ imported: 0, keptLocal: 1, conflicts: [] });
    const unsafeText = 'password=synthetic-placeholder';
    const unsafeVersionId = randomUUID();
    const unsafe = { type: 'agent:instruction-draft', id: JSON.stringify([agentId, unsafeVersionId, createHash('sha256').update(unsafeText).digest('hex')]),
      updatedAt: at, value: { agentId, sourceAgentName: '合成 Agent', sourceVersionId: unsafeVersionId, sourceVersionNumber: 2,
        instructionsDigest: createHash('sha256').update(unsafeText).digest('hex'), instructions: unsafeText, sourceCreatedAt: at } };
    const rejected = await targetAdapter.applyRecords({ mode: 'incremental', scopes: ['agent-instructions'], records: [unsafe], confirmed: true,
      archiveBindingId: 'binding-agent', sourceManifestDigest: 'b'.repeat(64) });
    expect(rejected.imported).toBe(0);
    expect(targetAdapter.listRecoveryEvidence('binding-agent').agentInstructions).toHaveLength(1);
    expect(targetAdapter.listRecoveryEvidence('another-binding').agentInstructions).toHaveLength(0);
  });

  it('exports nonterminal work as a pending-checkpoint and never inserts it into the execution queue', async () => {
    const source = fixture();
    source.db.prepare("INSERT INTO positions(id,name,description,is_template,created_at,updated_at) VALUES('pos-t','岗位','',0,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')").run();
    source.db.prepare("INSERT INTO agents(id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at) VALUES('agent-t','Agent','',NULL,'pos-t',NULL,NULL,'enabled','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')").run();
    source.db.prepare(`INSERT INTO workbench_handoffs(id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,execution_status,created_at)
      VALUES('handoff-t','request-t','signature-t','合成任务',NULL,'agent-t','{}','pending_execution_adapter','running','2026-12-01T00:00:00.000Z')`).run();
    const records = await new WorkbenchRecoveryAdapter(source).listRecords(['tasks']);
    expect(records).toEqual([expect.objectContaining({ type: 'task:pending-checkpoint', id: 'handoff-t', updatedAt: '' })]);
    expect(source.db.prepare("SELECT COUNT(*) AS n FROM workbench_execution_queue").get().n).toBe(0);
  });

  it('keeps completed tasks with archived accepted reviews as pending evidence, never as local sign-off', async () => {
    const source = fixture();
    source.db.prepare("INSERT INTO agents(id,name,description,created_at,updated_at,status) VALUES('agent-reviewed','复核合成','', '2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z','disabled')").run();
    source.db.prepare(`INSERT INTO workbench_handoffs(id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,execution_status,execution_result_json,execution_completed_at,created_at)
      VALUES('handoff-reviewed','request-reviewed','sig','已完成任务',NULL,'agent-reviewed','{}','pending_execution_adapter','completed','{"text":"合成结果"}','2026-12-02T00:00:00.000Z','2026-12-01T00:00:00.000Z')`).run();
    source.db.prepare(`INSERT INTO workbench_review_requests(id,handoff_id,session_id,result_digest,result_summary,risk,rationale,authorization_ref,status,created_at,decided_at,decided_by,reason)
      VALUES('review-reviewed','handoff-reviewed','session-reviewed',?,'合成摘要','important','合成依据','synthetic-authorization','accepted','2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z','owner','合成签收')`).run('a'.repeat(64));
    const records = await new WorkbenchRecoveryAdapter(source).listRecords(['tasks']);
    expect(records).toEqual([expect.objectContaining({ type: 'task:pending-checkpoint', id: 'handoff-reviewed', updatedAt: '' })]);
    expect(records[0].value.reason).toContain('不能由清单摘要证明');
  });

  it('restores project modules disconnected and disabled without traffic permission', async () => {
    const source = fixture();
    const target = fixture();
    const at = '2026-12-01T08:00:00.000Z';
    for (const store of [source, target]) {
      store.db.exec(OPERATIONS_SCHEMA);
      store.db.exec(GITHUB_PROJECT_OBSERVATIONS_SCHEMA);
      store.db.exec(`CREATE TABLE workbench_project_douyin_settings(card_id TEXT PRIMARY KEY REFERENCES workbench_cards(id),enabled INTEGER NOT NULL,updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE workbench_project_douyin_accounts(card_id TEXT NOT NULL REFERENCES workbench_cards(id),account_identity TEXT NOT NULL,PRIMARY KEY(card_id,account_identity)) STRICT;`);
    }
    source.db.prepare("INSERT INTO workbench_cards(id,title,project_name,description,created_at,updated_at) VALUES('card-mod','项目卡','示例项目','合成',?,?)").run(at, at);
    source.db.prepare("INSERT INTO workbench_operating_projects VALUES('card-mod','github',1,?,?)").run(at, at);
    source.db.prepare("INSERT INTO workbench_operating_capabilities VALUES('card-mod','github',1,?,?)").run(at, at);
    source.db.prepare("INSERT INTO workbench_attention_visibility VALUES('issue-mod','hide',?)").run(at);
    source.db.prepare("INSERT INTO workbench_operating_preferences VALUES('overview-view','projects',?)").run(at);
    source.db.prepare("INSERT INTO workbench_operating_preferences VALUES('desk-task-filter','done',?)").run(at);
    source.db.prepare("INSERT INTO workbench_github_project_bindings VALUES('binding-mod','card-mod','card-mod','owner','repo','active',1,?,NULL,?,?)").run(at, at, at);
    source.db.prepare("INSERT INTO workbench_project_douyin_settings VALUES('card-mod',1,?)").run(at);
    source.db.prepare("INSERT INTO workbench_project_douyin_accounts VALUES('card-mod','synthetic-account')").run();

    const records = await new WorkbenchRecoveryAdapter(source).listRecords(['projects', 'preferences']);
    const result = await new WorkbenchRecoveryAdapter(target).applyRecords({ mode: 'overwrite', scopes: ['projects', 'preferences'], records, confirmed: true });
    expect(result.imported).toBe(9);
    expect(target.db.prepare("SELECT preset,preset_version FROM workbench_operating_projects").get()).toEqual({ preset: 'github', preset_version: 1 });
    expect(target.db.prepare("SELECT status,traffic_permission,last_error FROM workbench_github_project_bindings").get()).toEqual({ status: 'disconnected', traffic_permission: 0, last_error: null });
    expect(target.db.prepare("SELECT enabled FROM workbench_project_douyin_settings").get()).toEqual({ enabled: 0 });
    expect(target.db.prepare("SELECT card_id,account_identity FROM workbench_project_douyin_accounts").get()).toEqual({ card_id: 'card-mod', account_identity: 'synthetic-account' });
    expect(target.db.prepare("SELECT setting,value,updated_at FROM workbench_operating_preferences ORDER BY setting").all()).toEqual([
      { setting: 'desk-task-filter', value: 'done', updated_at: at }, { setting: 'overview-view', value: 'projects', updated_at: at },
    ]);
    expect(records.find((item) => item.type === 'project:capability').updatedAt).toBe(at);
  });

  it('restores the completed GitHub release acceptance record and team binding without execution state', async () => {
    const source = fixture();
    const target = fixture();
    const at = '2026-12-01T08:00:00.000Z';
    for (const store of [source, target]) store.db.exec(`CREATE TABLE workbench_operating_team(
      card_id TEXT NOT NULL REFERENCES workbench_cards(id), role TEXT NOT NULL, agent_id TEXT NOT NULL REFERENCES agents(id),
      version INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id,role), UNIQUE(card_id,agent_id)) STRICT;`);
    source.db.prepare("INSERT INTO agents(id,name,description,project_name,position_id,manager_id,role_label,status,created_at,updated_at) VALUES('agent-gh','CEO','合成','示例项目',NULL,NULL,NULL,'enabled',?,?)").run(at, at);
    source.db.prepare("INSERT INTO workbench_cards(id,title,project_name,responsible_agent_id,description,created_at,updated_at) VALUES('card-gh','项目卡','示例项目','agent-gh','合成',?,?)").run(at, at);
    source.db.prepare("INSERT INTO workbench_operating_team VALUES('card-gh','director','agent-gh',1,?)").run(at);
    source.db.prepare("INSERT INTO workbench_github_release_changes VALUES('AI一人公司','randomGGo/dsh-ai-one-person-company',74,'v0.1.74','v0.1.73','https://github.com/randomGGo/dsh-ai-one-person-company/releases/tag/v0.1.74','2026-11-01T00:00:00.000Z',?)").run(at);
    const checklist = GITHUB_UPGRADE_CHECKLIST;
    const results = { [checklist[0].id]: { result: 'passed', recordedAt: at } };
    source.db.prepare(`INSERT INTO workbench_handoffs(id,request_id,request_signature,goal,card_id,agent_id,snapshot_json,status,execution_status,execution_completed_at,created_at)
      VALUES('handoff-gh','request-gh','signature-gh','升级验收', 'card-gh','agent-gh','{"purpose":"github-upgrade"}','pending_execution_adapter','completed',?,?)`).run(at, at);
    source.db.prepare(`INSERT INTO workbench_github_upgrade_tasks(handoff_id,project_name,repository,change_id,is_primary,checklist_json,results_json,checks_version,decision,decided_at,decision_reason)
      VALUES('handoff-gh','AI一人公司','randomGGo/dsh-ai-one-person-company',74,1,?,?,1,'accepted',?,NULL)`).run(JSON.stringify(checklist), JSON.stringify(results), at);

    const adapter = new WorkbenchRecoveryAdapter(source);
    const records = await adapter.listRecords(['projects', 'agents', 'tasks']);
    expect(records.find((item) => item.type === 'task:github-upgrade')).toEqual(expect.objectContaining({
      id: 'handoff-gh', updatedAt: at,
      value: expect.objectContaining({ upgrade: expect.objectContaining({ decision: 'accepted', checks_version: 1 }) }),
    }));
    const result = await new WorkbenchRecoveryAdapter(target).applyRecords({ mode: 'overwrite', scopes: ['projects', 'agents', 'tasks'], records, confirmed: true });
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].reason).toContain('仅作为来源证据');
    expect(target.db.prepare("SELECT execution_status,execution_result_json,execution_completed_at FROM workbench_handoffs WHERE id='handoff-gh'").get())
      .toEqual({ execution_status: 'completed', execution_result_json: null, execution_completed_at: at });
    expect(target.db.prepare("SELECT decision,decided_at,checks_version,results_json FROM workbench_github_upgrade_tasks WHERE handoff_id='handoff-gh'").get())
      .toEqual({ decision: null, decided_at: null, checks_version: 0, results_json: '{}' });
    const restoredSnapshot = JSON.parse(target.db.prepare("SELECT snapshot_json FROM workbench_handoffs WHERE id='handoff-gh'").get().snapshot_json);
    expect(restoredSnapshot.recoveredFromArchive).toBe(true);
    expect(restoredSnapshot.agent).toEqual(expect.objectContaining({ id: 'agent-gh', name: 'CEO', projectName: '示例项目' }));
    expect(restoredSnapshot.card).toEqual(expect.objectContaining({ id: 'card-gh', title: '项目卡', projectName: '示例项目' }));
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM workbench_execution_queue").get().n).toBe(0);
    expect(target.db.prepare("SELECT status FROM agents WHERE id='agent-gh'").get().status).toBe('disabled');
    expect(target.db.prepare("SELECT agent_id FROM workbench_operating_team WHERE card_id='card-gh' AND role='director'").get().agent_id).toBe('agent-gh');
    target.db.prepare("UPDATE workbench_github_upgrade_tasks SET decision='returned',decided_at=?,decision_reason='本机决定' WHERE handoff_id='handoff-gh'").run(at);
    const current = await new WorkbenchRecoveryAdapter(target).listRecords(['projects', 'agents', 'tasks']);
    const second = await new WorkbenchRecoveryAdapter(target).applyRecords({ mode: 'overwrite', scopes: ['projects', 'agents', 'tasks'], records, expectedLocal: current, confirmed: true });
    expect(second.keptLocal).toBeGreaterThan(0);
    expect(second.conflicts.some((item) => item.type === 'task:github-upgrade')).toBe(false);
    expect(target.db.prepare("SELECT decision,decision_reason FROM workbench_github_upgrade_tasks WHERE handoff_id='handoff-gh'").get())
      .toEqual({ decision: 'returned', decision_reason: '本机决定' });
  });

  it('preserves a local row changed after the preview snapshot', async () => {
    const target = fixture();
    const at = '2026-12-01T08:00:00.000Z';
    target.db.prepare("INSERT INTO workbench_cards(id,title,description,created_at,updated_at) VALUES('card-race','before','',?,?)").run(at, at);
    const adapter = new WorkbenchRecoveryAdapter(target);
    const expectedLocal = await adapter.listRecords(['projects']);
    target.db.prepare("UPDATE workbench_cards SET title='changed locally',updated_at=? WHERE id='card-race'").run('2026-12-02T08:00:00.000Z');
    const result = await adapter.applyRecords({ mode: 'overwrite', scopes: ['projects'], expectedLocal, confirmed: true,
      records: [{ type: 'project:card', id: 'card-race', updatedAt: '2026-12-03T08:00:00.000Z', value: {
        id: 'card-race', title: 'archive copy', project_name: null, group_name: null, responsible_agent_id: null,
        description: '', created_at: at, updated_at: '2026-12-03T08:00:00.000Z', deleted_at: null, archived_at: null,
      } }] });
    expect(result.conflicts).toHaveLength(1);
    expect(target.db.prepare("SELECT title FROM workbench_cards WHERE id='card-race'").get().title).toBe('changed locally');
  });

  it('rejects an outer ID that does not match the payload primary key', async () => {
    const target = fixture();
    const at = '2026-12-01T08:00:00.000Z';
    target.db.prepare("INSERT INTO workbench_cards(id,title,description,created_at,updated_at) VALUES('card-target','本机值','',?,?)").run(at, at);
    const result = await new WorkbenchRecoveryAdapter(target).applyRecords({ mode: 'overwrite', scopes: ['projects'], confirmed: true,
      records: [{ type: 'project:card', id: 'card-attacker', updatedAt: '2026-12-02T08:00:00.000Z', value: {
        id: 'card-target', title: '不应覆盖', project_name: null, group_name: null, responsible_agent_id: null,
        description: '', created_at: at, updated_at: '2026-12-02T08:00:00.000Z', deleted_at: null, archived_at: null,
      } }] });
    expect(result.imported).toBe(0);
    expect(result.conflicts).toHaveLength(1);
    expect(target.db.prepare("SELECT title FROM workbench_cards WHERE id='card-target'").get().title).toBe('本机值');
  });

  it('restores only relative archive references after the destination card and binding are confirmed', async () => {
    const source = fixture();
    const target = fixture();
    const at = '2026-12-01T08:00:00.000Z';
    for (const store of [source, target]) store.db.exec(`CREATE TABLE archive_workspace_card_links(
      card_id TEXT NOT NULL REFERENCES workbench_cards(id), rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id,rel_path));`);
    source.db.prepare("INSERT INTO workbench_cards(id,title,description,created_at,updated_at) VALUES('card-archive','档案卡','',?,?)").run(at, at);
    source.db.prepare("INSERT INTO archive_workspace_card_links(card_id,rel_path,created_at) VALUES('card-archive','02-项目档案/示例.md',?)").run(at);
    const manifestRecords = await new WorkbenchRecoveryAdapter(source).listRecords(['projects', 'archive-references']);
    expect(JSON.stringify(manifestRecords)).not.toContain(source.directory ?? 'synthetic-workbench-recovery');
    const archiveWorkspace = {
      getArchiveLocation: async () => ({ identityValid: true, bindingId: 'synthetic-binding' }),
      saveCardArchiveLink: async (cardId, relPath, bindingId) => {
        if (bindingId !== 'synthetic-binding') throw new Error('binding mismatch');
        target.db.prepare('INSERT OR IGNORE INTO archive_workspace_card_links(card_id,rel_path,created_at) VALUES(?,?,?)').run(cardId, relPath, '2026-12-08T00:00:00.000Z');
      },
    };
    const adapter = new WorkbenchRecoveryAdapter(target, { archiveWorkspace });
    const needsConfirmation = await adapter.applyRecords({ mode: 'incremental', scopes: ['projects', 'archive-references'], records: manifestRecords, confirmed: false });
    expect(needsConfirmation.conflicts.some((item) => item.type === 'archive:card-link')).toBe(true);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM archive_workspace_card_links').get().n).toBe(0);
    const expectedLocal = await adapter.listRecords(['projects', 'archive-references']);
    const restored = await adapter.applyRecords({ mode: 'incremental', scopes: ['projects', 'archive-references'], records: manifestRecords,
      expectedLocal, confirmed: true, archiveBindingConfirmed: true, archiveBindingId: 'synthetic-binding' });
    expect(restored.imported).toBe(2);
    expect(target.db.prepare('SELECT card_id,rel_path,created_at FROM archive_workspace_card_links').get())
      .toEqual({ card_id: 'card-archive', rel_path: '02-项目档案/示例.md', created_at: at });
  });
});
