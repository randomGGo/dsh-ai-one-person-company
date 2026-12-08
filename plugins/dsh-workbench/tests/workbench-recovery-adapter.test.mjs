import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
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
    expect(target.db.prepare("SELECT COUNT(*) AS n FROM workbench_handoffs WHERE id='handoff-pending'").get().n).toBe(0);
    expect(target.db.prepare('SELECT COUNT(*) AS n FROM workbench_execution_queue').get().n).toBe(0);
    expect(adapter.listRecoveryEvidence('binding-one').tasks).toEqual([expect.objectContaining({
      id: 'handoff-pending', sourceStatus: 'running', goal: '合成来源任务', sourceBindingId: 'binding-one', sourceManifestDigest: '1'.repeat(64),
    })]);
    const portable = (await adapter.listRecords(['tasks'])).find((item) => item.type === 'task:recovery-evidence');
    const secondTarget = fixture();
    const secondAdapter = new WorkbenchRecoveryAdapter(secondTarget);
    await secondAdapter.applyRecords({ mode: 'incremental', scopes: ['tasks'], records: [portable], confirmed: true,
      archiveBindingId: 'binding-two', sourceManifestDigest: '2'.repeat(64) });
    expect(secondAdapter.listRecoveryEvidence('binding-two').tasks[0]).toMatchObject({
      id: 'handoff-pending', sourceBindingId: 'binding-one', sourceManifestDigest: '1'.repeat(64),
    });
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
    source.db.prepare("INSERT INTO workbench_operating_capabilities VALUES('card-mod','github-observation',1,?,?)").run(at, at);
    source.db.prepare("INSERT INTO workbench_attention_visibility VALUES('issue-mod','hide',?)").run(at);
    source.db.prepare("INSERT INTO workbench_operating_preferences VALUES('overview-view','projects',?)").run(at);
    source.db.prepare("INSERT INTO workbench_operating_preferences VALUES('desk-task-filter','done',?)").run(at);
    source.db.prepare("INSERT INTO workbench_github_project_bindings VALUES('binding-mod','project-mod','card-mod','owner','repo','active',1,?,NULL,?,?)").run(at, at, at);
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
    const checklist = [{ id: 'synthetic-check', title: '合成检查', action: '核对合成状态', expected: '通过', basis: '测试' }];
    const results = { 'synthetic-check': { result: 'passed', recordedAt: at } };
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
    expect(second.conflicts.some((item) => item.reason.includes('已有 GitHub 验收决定'))).toBe(true);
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
