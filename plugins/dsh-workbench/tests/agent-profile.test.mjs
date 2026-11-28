import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkbenchStore } from '../src/host/store.mjs';
import { normalizeAgentProfile } from '../src/shared/agent-profile.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../src/shared/default-organization.mjs';

const stateDirs = [];

function createStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-profile-'));
  stateDirs.push(stateDir);
  return { stateDir, store: new WorkbenchStore(stateDir) };
}

afterEach(() => {
  for (const stateDir of stateDirs.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('Agent profile normalization and persistence', () => {
  it('keeps the company CEO as the sole root and defaults new or edited members to CEO', async () => {
    const { store } = createStore();
    try {
      ensureDefaultOrganization(store);
      const manager = await store.createAgent({ name: 'Synthetic manager', managerId: null });
      expect(manager.managerId).toBe(DEFAULT_CEO_AGENT_ID);
      const member = await store.createAgent({ name: 'Synthetic member', managerId: manager.id });
      expect(member.managerId).toBe(manager.id);
      expect((await store.updateAgent({ id: member.id, managerId: null })).managerId).toBe(DEFAULT_CEO_AGENT_ID);
      expect((await store.createAgent({ name: 'Omitted manager' })).managerId).toBe(DEFAULT_CEO_AGENT_ID);
      expect(() => store.updateAgent({ id: DEFAULT_CEO_AGENT_ID, managerId: manager.id })).toThrow('default-ceo-cannot-have-manager');
      expect(store.org.getAgent(DEFAULT_CEO_AGENT_ID).managerId).toBeNull();
      expect(store.org.listAgents().filter((agent) => !agent.managerId).map((agent) => agent.id)).toEqual([DEFAULT_CEO_AGENT_ID]);
    } finally { store.close(); }
  });

  it('rejects a disconnected legacy manager transactionally and permits explicit repair under CEO', async () => {
    const { stateDir, store } = createStore();
    try {
      const legacy = await store.createAgent({ name: 'Legacy synthetic root', instructions: '# Synthetic' });
      ensureDefaultOrganization(store);
      const member = await store.createAgent({ name: 'Synthetic member' });
      const before = store.org.listAgents();
      const versions = store.listAgentProfileVersions(member.id);
      const files = fs.readdirSync(path.join(stateDir, 'agent-profiles'), { recursive: true }).sort();
      await expect(store.createAgent({ name: 'Rejected child', managerId: legacy.id })).rejects.toThrow('agent-must-report-to-ceo');
      await expect(store.updateAgent({ id: member.id, name: 'Rejected edit', managerId: legacy.id })).rejects.toThrow('agent-must-report-to-ceo');
      expect(store.org.listAgents()).toEqual(before);
      expect(store.listAgentProfileVersions(member.id)).toEqual(versions);
      expect(fs.readdirSync(path.join(stateDir, 'agent-profiles'), { recursive: true }).sort()).toEqual(files);
      expect((await store.updateAgent({ id: legacy.id })).managerId).toBe(DEFAULT_CEO_AGENT_ID);
      expect((await store.updateAgent({ id: member.id, managerId: legacy.id })).managerId).toBe(legacy.id);
    } finally { store.close(); }
  });

  it('keeps instruction text as Markdown, pins archive operations, and rejects traversal paths', () => {
    expect(normalizeAgentProfile({
      name: ' Agent ', instructions: '# Notes', color: '#AABBCC',
      archiveGrants: [
        { path: '02-项目/甲', archiveBindingId: 'binding-1', operations: ['read', 'delete', 'hack'] },
      ],
    })).toMatchObject({
      name: 'Agent', instructions: '# Notes', color: '#AABBCC',
      archiveGrants: [{ path: '02-项目/甲', archiveBindingId: 'binding-1', operations: ['read', 'delete'] }],
    });
    expect(() => normalizeAgentProfile({ name: 'Agent', archiveGrants: [{ path: '../outside', operations: ['read'] }] })).toThrow('invalid-agent-archive-path');
    expect(() => normalizeAgentProfile({ name: 'Agent', archiveGrants: [{ path: 'C:\\secret', operations: ['read'] }] })).toThrow('invalid-agent-archive-path');
  });

  it('round-trips one editable shape through SQLite and a relative Markdown reference', async () => {
    const { store } = createStore();
    try {
      const agent = await store.createAgent({ name: 'Profile Agent', description: 'Duty', deliverables: '交付清单', color: '#AABBCC', instructions: '# Agent', managerId: null });
      expect(agent).toMatchObject({ name: 'Profile Agent', description: 'Duty', deliverables: '交付清单', color: '#AABBCC', instructions: '# Agent' });
      expect(agent.instructionsPath).toMatch(/^agent-profiles\/agent-[^/]+\/[0-9a-f-]+\.md$/);
      const markdownPath = path.join(path.dirname(store.databasePath), agent.instructionsPath);
      expect(fs.readFileSync(markdownPath, 'utf8')).toBe('# Agent');
      expect(store.listAgents().find((item) => item.id === agent.id)).toMatchObject(agent);
      const updated = await store.updateAgent({ id: agent.id, name: 'Profile Agent 2', description: 'Changed', managerId: null });
      expect(updated).toMatchObject({ name: 'Profile Agent 2', deliverables: '交付清单', instructions: '# Agent', color: '#AABBCC' });
    } finally { store.close(); }
  });

  it('records append-only Owner versions with exact safe metadata and checks the selected instruction file', async () => {
    const { store } = createStore();
    try {
      const position = store.createPosition({ name: '岗位历史', description: '岗位说明' });
      const skill = store.createSkill({ name: '技能历史', description: '技能说明' });
      const first = await store.createAgent({ name: '历史 Agent', description: '初始职责', deliverables: '初始交付', color: '#112233', positionId: position.id,
        skillIds: [skill.id], managerId: null, instructions: '旧版指令' });
      const firstVersion = store.listAgentProfileVersions(first.id)[0];
      expect(firstVersion).toMatchObject({ versionNumber: 1, name: '历史 Agent', description: '初始职责' });
      const firstConfig = JSON.parse(store.db.prepare('SELECT config_json FROM workbench_agent_profile_versions WHERE version_id=?').get(firstVersion.versionId).config_json);
      expect(firstConfig).toEqual({ name: '历史 Agent', description: '初始职责', deliverables: '初始交付', color: '#112233', positionId: position.id, skillIds: [skill.id] });
      expect(firstConfig).not.toHaveProperty('projectName');
      expect(firstConfig).not.toHaveProperty('managerId');
      expect(firstConfig).not.toHaveProperty('cardIds');
      expect(firstConfig).not.toHaveProperty('archiveGrants');
      expect(store.getAgentProfileVersion(first.id, firstVersion.versionId)).toMatchObject({
        agentId: first.id, versionNumber: 1, instructions: '旧版指令', profile: firstConfig,
      });

      await store.updateAgent({ id: first.id, name: '历史 Agent 二版', description: '新职责', instructions: '新版指令' });
      const versions = store.listAgentProfileVersions(first.id);
      expect(versions.map((item) => item.versionNumber)).toEqual([2, 1]);
      expect(store.getAgentProfileVersion(first.id, firstVersion.versionId).instructions).toBe('旧版指令');
      const other = await store.createAgent({ name: '另一个 Agent', instructions: '另一份指令' });
      await expect(Promise.resolve().then(() => store.getAgentProfileVersion(other.id, firstVersion.versionId))).rejects.toThrow('agent-profile-version-not-found');

      const firstPath = store.db.prepare('SELECT instructions_relative_path FROM workbench_agent_profile_versions WHERE version_id=?').get(firstVersion.versionId).instructions_relative_path;
      const filePath = path.join(path.dirname(store.databasePath), firstPath);
      const parked = `${filePath}.parked`;
      fs.renameSync(filePath, parked);
      expect(store.listAgentProfileVersions(first.id)).toHaveLength(2);
      await expect(Promise.resolve().then(() => store.getAgentProfileVersion(first.id, firstVersion.versionId))).rejects.toThrow('agent-profile-version-instructions-unavailable');
      fs.renameSync(parked, filePath);
      fs.writeFileSync(filePath, '被替换的指令');
      await expect(Promise.resolve().then(() => store.getAgentProfileVersion(first.id, firstVersion.versionId))).rejects.toThrow('agent-profile-version-digest-mismatch');
    } finally { store.close(); }
  });

  it('rolls back profile and version when appending a saved version fails', async () => {
    const { store } = createStore();
    try {
      const agent = await store.createAgent({ name: '事务 Agent', instructions: '原指令' });
      const original = store.listAgentProfileVersions(agent.id);
      store.db.exec(`CREATE TRIGGER reject_profile_version BEFORE INSERT ON workbench_agent_profile_versions
        BEGIN SELECT RAISE(ABORT, 'reject-profile-version'); END;`);
      await expect(store.updateAgent({ id: agent.id, name: '不得落库', instructions: '新指令' })).rejects.toThrow('reject-profile-version');
      expect(store.org.getAgent(agent.id).name).toBe('事务 Agent');
      expect(store.listAgentProfileVersions(agent.id)).toEqual(original);
      expect(store.agentProfile(store.org.getAgent(agent.id)).instructions).toBe('原指令');
      const profileDir = path.join(path.dirname(store.databasePath), 'agent-profiles', agent.id);
      expect(fs.readdirSync(profileDir)).toHaveLength(1);
    } finally { store.close(); }
  });

  it('loads one enabled Agent profile at a time and rejects cross-Agent Markdown references', async () => {
    const { store } = createStore();
    try {
      const first = await store.createAgent({ name: 'First Agent', instructions: '仅首位 Agent 可见' });
      const second = await store.createAgent({ name: 'Second Agent', instructions: '仅第二位 Agent 可见' });
      expect(store.getEnabledAgentProfile(first.id).instructions).toBe('仅首位 Agent 可见');
      expect(store.getEnabledAgentProfile(second.id).instructions).toBe('仅第二位 Agent 可见');
      store.db.prepare('UPDATE workbench_agent_profiles SET instructions_relative_path=? WHERE agent_id=?')
        .run(second.instructionsPath, first.id);
      expect(store.getEnabledAgentProfile(first.id).instructions).toBe('');
      expect(store.getEnabledAgentProfile(second.id).instructions).toBe('仅第二位 Agent 可见');
    } finally { store.close(); }
  });

  it('rolls back Org creation when the dedicated Markdown directory cannot be written', async () => {
    const { stateDir, store } = createStore();
    try {
      fs.writeFileSync(path.join(stateDir, 'agent-profiles'), 'not a directory');
      await expect(store.createAgent({ name: 'Must Roll Back', instructions: '# Fail' })).rejects.toThrow();
      expect(store.org.listAgents().some((agent) => agent.name === 'Must Roll Back')).toBe(false);
    } finally { store.close(); }
  });

  it('assigns card owners on Agent creation and update and rejects invalid choices', async () => {
    const { store } = createStore();
    try {
      const card = store.saveCard({ id: 'profile-card', title: '待负责卡', projectName: '项目甲', responsibleAgentId: null });
      const originalCard = store.saveCard({ id: 'original-profile-card', title: '原负责卡', projectName: '项目甲', responsibleAgentId: null });
      const agent = await store.createAgent({ name: 'Owner Agent', managerId: null, cardIds: [originalCard.id] });
      expect(agent.cardIds).toEqual([originalCard.id]);
      expect(store.getCard(originalCard.id).responsibleAgentId).toBe(agent.id);
      const updated = await store.updateAgent({
        id: agent.id, name: agent.name, description: agent.description, projectName: '项目甲',
        managerId: null, cardIds: [card.id],
      });
      expect(updated.cardIds).toEqual([card.id]);
      expect(store.getCard(card.id).responsibleAgentId).toBe(agent.id);
      expect(store.getCard(originalCard.id).responsibleAgentId).toBeNull();
      await expect(store.updateAgent({
        id: agent.id, name: 'Invalid Change', description: agent.description, projectName: '项目甲',
        managerId: null, cardIds: ['missing-card'],
      })).rejects.toThrow('invalid-agent-card');
      expect(store.org.getAgent(agent.id).name).toBe(agent.name);
      expect(store.getCard(card.id).responsibleAgentId).toBe(agent.id);
    } finally { store.close(); }
  });

  it('keeps grants pinned to their archive generation when the bound root changes', async () => {
    const { store } = createStore();
    try {
      store.db.exec("CREATE TABLE archive_workspace_location (id INTEGER PRIMARY KEY, binding_id TEXT NOT NULL); INSERT INTO archive_workspace_location VALUES (1,'binding-old')");
      const agent = await store.createAgent({
        name: 'Scoped Agent', managerId: null,
        archiveGrants: [{ path: '02-项目/甲', archiveBindingId: 'binding-old', operations: ['read'] }],
      });
      store.db.prepare("UPDATE archive_workspace_location SET binding_id='binding-new' WHERE id=1").run();
      const updated = await store.updateAgent({ id: agent.id, name: 'Scoped Agent 2', description: '', managerId: null });
      expect(updated.archiveGrants[0]).toMatchObject({ path: '02-项目/甲', archiveBindingId: 'binding-old', operations: ['read'] });
      await expect(store.updateAgent({
        id: agent.id, name: 'Scoped Agent 3', description: '', managerId: null,
        archiveGrants: [{ path: '02-项目/甲', archiveBindingId: 'binding-other', operations: ['read'] }],
      })).rejects.toThrow('agent-archive-grant-binding-stale');
    } finally { store.close(); }
  });

  it('rejects a stale edit inside the transaction before changing permissions or saving a version', async () => {
    const { store, stateDir } = createStore();
    try {
      store.db.exec("CREATE TABLE archive_workspace_location (id INTEGER PRIMARY KEY, binding_id TEXT NOT NULL); INSERT INTO archive_workspace_location VALUES (1,'fixture-binding')");
      const archiveGrants = [{ path: 'fixture-docs', archiveBindingId: 'fixture-binding', operations: ['read'] }];
      const agent = await store.createAgent({ name: 'Fixture Agent', archiveGrants });
      const { editRevision } = store.listAgents().find((item) => item.id === agent.id);
      const outgoing = { id: agent.id, expectedEditRevision: editRevision };

      const [revocation, staleEdit] = await Promise.allSettled([
        store.updateAgent({ ...outgoing, archiveGrants: [] }),
        store.updateAgent({ ...outgoing, name: 'Stale draft', archiveGrants }),
      ]);

      expect(revocation.status).toBe('fulfilled');
      expect(staleEdit).toMatchObject({ status: 'rejected', reason: { message: 'agent-edit-conflict' } });
      expect(editRevision).toMatch(/^[a-f0-9]{64}$/);
      expect(revocation.value.editRevision).not.toBe(editRevision);
      expect(store.listAgents().find((item) => item.id === agent.id)).toMatchObject({
        name: agent.name, archiveGrants: [], editRevision: revocation.value.editRevision,
      });
      expect(store.listAgentProfileVersions(agent.id).map((version) => version.versionNumber)).toEqual([2, 1]);
      expect(fs.readdirSync(path.join(stateDir, 'agent-profiles', agent.id))).toHaveLength(2);
    } finally { store.close(); }
  });

  it('blocks an in-flight guarded edit when the Agent is disabled before its transaction', async () => {
    const { store } = createStore();
    try {
      const agent = await store.createAgent({ name: 'Fixture Agent' });
      const { editRevision } = store.listAgents().find((item) => item.id === agent.id);
      const pending = store.updateAgent({ id: agent.id, name: 'Stale name', expectedEditRevision: editRevision });
      store.org.setAgentStatus(agent.id, 'disabled');
      await expect(pending).rejects.toThrow('agent-edit-conflict');
      expect(store.org.getAgent(agent.id)).toMatchObject({ name: agent.name, status: 'disabled' });
      expect(store.listAgentProfileVersions(agent.id)).toHaveLength(1);
    } finally { store.close(); }
  });
});
