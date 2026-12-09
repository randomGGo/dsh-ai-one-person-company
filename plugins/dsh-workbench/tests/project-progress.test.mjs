import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createOperationsWorkspaceActions, OPERATIONS_SCHEMA, registerOperatingProjectForCard } from '../src/host/operations-workspace.mjs';
import { WorkbenchRecoveryAdapter } from '../src/host/recovery/workbench-recovery-adapter.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { projectProgressInput } from '../src/client/schemas.mjs';
import { ProjectOverview } from '../src/client/WorkspacePages.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';

const temporary = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workbench-project-progress-'));
  temporary.push(stateDir);
  const store = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
  stores.push(store);
  return { store, stateDir };
}

function closeStore(store) {
  store.close();
  stores.splice(stores.indexOf(store), 1);
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const stateDir of temporary.splice(0)) fs.rmSync(stateDir, { recursive: true, force: true });
});

const record = (projectName, changes = {}) => ({
  projectName, checkDate: null, lastProgressDate: null, lastProgressNote: '',
  businessStatus: 'normal', statusReason: '', ...changes,
});

describe('project progress records', () => {
  it('keeps distinct progress for same-name projects through rename, conflict and archive retries', async () => {
    const { store } = openStore();
    createOperationsWorkspaceActions({ store, requireOwner() {} });
    const a = store.saveCard({ title: '项目甲卡', projectName: '同名' });
    const b = store.saveCard({ title: '项目乙卡', projectName: '同名' });
    const legacy = store.saveCard({ title: '旧项目卡', projectName: '同名' });
    for (const card of [a, b]) registerOperatingProjectForCard(store, card.id);
    store.saveProjectProgress(record('同名', { businessStatus: 'waiting_input', statusReason: '旧项目资料' }));
    const input = record('同名', { projectCardId: a.id, businessStatus: 'blocked', statusReason: '甲的阻塞',
      baseline: record('同名') });
    const saved = store.saveProjectProgress(input);
    store.saveProjectProgress(record('同名', { projectCardId: b.id, businessStatus: 'paused', statusReason: '乙的暂停' }));
    expect(store.saveProjectProgress(input)).toEqual(saved);
    expect(() => store.saveProjectProgress({ ...input, statusReason: '冲突' })).toThrow('project-progress-conflict');
    expect(() => store.saveProjectProgress({ ...input, projectCardId: legacy.id })).toThrow('project-not-found');
    store.saveCard({ ...a, projectName: '甲改名' });

    const expected = [
      expect.objectContaining({ projectCardId: a.id, projectName: '甲改名', statusReason: '甲的阻塞', updatedAt: saved.updatedAt }),
      expect.objectContaining({ projectCardId: b.id, projectName: '同名', statusReason: '乙的暂停' }),
      expect.objectContaining({ projectName: '同名', statusReason: '旧项目资料' }),
    ];
    expect(store.listProjectProgress()).toEqual(expect.arrayContaining(expected));
    expect(store.listProjectProgress()).toHaveLength(3);
    expect(store.saveProjectProgress(input)).toEqual({ ...saved, projectName: '甲改名' });

    const { store: target } = openStore();
    createOperationsWorkspaceActions({ store: target, requireOwner() {} });
    const records = await new WorkbenchRecoveryAdapter(store).listRecords(['projects']);
    expect(records.filter(item => item.type === 'project:operating-progress').map(item => item.id).sort()).toEqual([a.id, b.id].sort());
    const importer = new WorkbenchRecoveryAdapter(target);
    const options = { mode: 'incremental', scopes: ['projects'], records, confirmed: true };
    expect((await importer.applyRecords(options)).conflicts).toEqual([]);
    expect(target.listProjectProgress()).toEqual(expect.arrayContaining(expected));
    expect((await importer.applyRecords(options)).imported).toBe(0);
    expect(target.listProjectProgress()).toHaveLength(3);
  });

  it('takes over unambiguous legacy progress once and preserves ambiguous legacy records for recovery', () => {
    const { store } = openStore();
    const a = store.saveCard({ title: '旧甲卡', projectName: '原项目' });
    const b = store.saveCard({ title: '旧乙卡', projectName: '重名' });
    store.saveCard({ title: '另一张重名卡', projectName: '重名' });
    const legacy = store.saveProjectProgress(record('原项目', { statusReason: '旧阻塞', businessStatus: 'blocked' }));
    store.saveProjectProgress(record('重名', { statusReason: '归属未知', businessStatus: 'paused' }));
    // Seed registration rows created by the preceding candidate before stable progress existed.
    store.db.exec(OPERATIONS_SCHEMA);
    store.db.exec('DROP TABLE IF EXISTS workbench_operating_project_progress');
    const register = store.db.prepare('INSERT INTO workbench_operating_projects VALUES(?,?,1,?,?)');
    for (const card of [a, b]) register.run(card.id, 'general', card.createdAt, card.updatedAt);
    createOperationsWorkspaceActions({ store, requireOwner() {} });
    store.saveCard({ ...a, projectName: '原项目改名' });
    expect(store.listProjectProgress()).toEqual(expect.arrayContaining([
      { ...legacy, projectCardId: a.id, projectName: '原项目改名' },
      expect.objectContaining({ projectName: '重名', statusReason: '归属未知' }),
    ]));
    expect(store.listProjectProgress().some(item => item.projectCardId === b.id)).toBe(false);
    expect(store.db.prepare('SELECT 1 FROM workbench_project_progress WHERE project_name=?').get('原项目')).toBeUndefined();
    createOperationsWorkspaceActions({ store, requireOwner() {} });
    expect(store.listProjectProgress()).toHaveLength(2);
  });
  it('migrates an existing database without changing cards or handoffs, and persists/clears explicit progress', async () => {
    const { store, stateDir } = openStore();
    const card = store.saveCard({ title: '内容卡', projectName: '内容项目' });
    const agent = await store.createAgent({ name: '内容 Agent', projectName: '内容项目' });
    const handoff = store.createHandoff({ requestId: '922e1eb4-5250-46c0-b756-0ded8f12bc72', goal: '既有交办', cardId: card.id, agentId: agent.id });
    closeStore(store);
    const oldDb = new DatabaseSync(path.join(stateDir, 'dsh-workbench.sqlite3'));
    oldDb.exec('DROP TABLE workbench_project_progress');
    oldDb.close();

    const migrated = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(migrated);
    expect(migrated.getCard(card.id).title).toBe('内容卡');
    expect(migrated.getHandoff(handoff.id).goal).toBe('既有交办');
    expect(migrated.listProjectProgress()).toEqual([]);

    const saved = migrated.saveProjectProgress(record('内容项目', {
      checkDate: '2024-02-29', lastProgressDate: '2024-02-28', lastProgressNote: '完成季度核对', businessStatus: 'blocked', statusReason: '等待供应数据',
    }));
    expect(saved).toMatchObject({ projectName: '内容项目', checkDate: '2024-02-29', lastProgressDate: '2024-02-28', businessStatus: 'blocked', statusReason: '等待供应数据' });
    migrated.saveMetric({ cardId: card.id, name: '本周新增', value: 1, unit: '次', period: '2026-11-06', source: 'manual', sourceLabel: '测试记录' });
    expect(migrated.queueHandoffExecution(handoff.id).execution.status).toBe('queued');
    expect(migrated.listProjectProgress()[0]).toMatchObject({ checkDate: saved.checkDate, lastProgressDate: saved.lastProgressDate, lastProgressNote: saved.lastProgressNote, businessStatus: saved.businessStatus });
    closeStore(migrated);

    const reopened = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(reopened);
    expect(reopened.listProjectProgress()[0]).toMatchObject({ projectName: '内容项目', checkDate: saved.checkDate, lastProgressDate: saved.lastProgressDate, lastProgressNote: saved.lastProgressNote, businessStatus: 'blocked', statusReason: saved.statusReason });
    expect(reopened.getHandoff(handoff.id).goal).toBe('既有交办');
    expect(reopened.getCard(card.id).metrics).toHaveLength(1);
    for (const businessStatus of ['paused', 'blocked', 'waiting_input', 'normal']) {
      expect(reopened.saveProjectProgress(record('内容项目', { checkDate: saved.checkDate, lastProgressDate: saved.lastProgressDate, lastProgressNote: saved.lastProgressNote, businessStatus })).businessStatus).toBe(businessStatus);
    }
    reopened.saveProjectProgress(record('内容项目'));
    expect(reopened.listProjectProgress()).toEqual([expect.objectContaining({ checkDate: null, lastProgressDate: null, lastProgressNote: '', businessStatus: 'normal', statusReason: '' })]);
    closeStore(reopened);

    const afterClear = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true });
    stores.push(afterClear);
    expect(afterClear.listProjectProgress()[0]).toMatchObject({ checkDate: null, lastProgressDate: null, lastProgressNote: '', businessStatus: 'normal' });
  });

  it('merges disjoint edits from two stores, rejects same-group conflicts, and clears paired fields', () => {
    const { store, stateDir } = openStore();
    store.saveCard({ title: '并发项目卡', projectName: '并发项目' });
    const baseline = record('并发项目', { lastProgressDate: '2026-11-01', lastProgressNote: '旧进展', businessStatus: 'normal' });
    store.saveProjectProgress(baseline);
    const other = new WorkbenchStore(stateDir, { syntheticExecutionIsolation: () => true }); stores.push(other);
    const checkEdit = { ...baseline, checkDate: '2026-11-10', baseline: { ...baseline } };
    store.saveProjectProgress(checkEdit);
    const statusEdit = { ...baseline, businessStatus: 'paused', statusReason: '合成暂停', baseline: { ...baseline } };
    const merged = other.saveProjectProgress(statusEdit);
    expect(merged).toMatchObject({ checkDate: '2026-11-10', businessStatus: 'paused', statusReason: '合成暂停', lastProgressDate: '2026-11-01', lastProgressNote: '旧进展' });
    expect(other.saveProjectProgress(statusEdit).updatedAt).toBe(merged.updatedAt);
    const stale = { ...baseline, businessStatus: 'blocked', statusReason: '另一个原因', baseline: { ...baseline } };
    expect(() => store.saveProjectProgress(stale)).toThrow('project-progress-conflict');
    expect(store.listProjectProgress()[0]).toMatchObject({ checkDate: '2026-11-10', businessStatus: 'paused', statusReason: '合成暂停' });
    const clear = { ...baseline, lastProgressDate: null, lastProgressNote: '', baseline: { ...baseline } };
    expect(other.saveProjectProgress(clear)).toMatchObject({ lastProgressDate: null, lastProgressNote: '' });
    closeStore(other);
  });

  it('matches project names exactly and validates actual calendar dates', () => {
    const { store } = openStore();
    const at = new Date().toISOString();
    for (const [id, name] of [['project-a', '同名项目'], ['project-b', '同名项目 ']]) {
      store.db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
        VALUES (?,?,?,NULL,'',?,?)`).run(id, id, name, at, at);
    }
    expect(store.saveProjectProgress(record('同名项目', { checkDate: '2024-02-29' })).projectName).toBe('同名项目');
    expect(store.saveProjectProgress(record('同名项目 ', { checkDate: '2026-02-28' })).projectName).toBe('同名项目 ');
    expect(store.listProjectProgress().map((item) => item.projectName)).toEqual(['同名项目', '同名项目 ']);
    expect(() => store.saveProjectProgress(record('同名项目', { checkDate: '2026-02-29' }))).toThrow('invalid-check-date');
    expect(() => store.saveProjectProgress(record('同名项目', { lastProgressDate: '2026-13-01' }))).toThrow('invalid-last-progress-date');
    expect(() => store.saveProjectProgress(record('不存在的项目'))).toThrow('project-not-found');
  });

  it('accepts an optional strict baseline while preserving legacy six-field calls', async () => {
    const dto = record('项目甲');
    const baseline = { checkDate: dto.checkDate, lastProgressDate: dto.lastProgressDate, lastProgressNote: dto.lastProgressNote, businessStatus: dto.businessStatus, statusReason: dto.statusReason };
    expect(projectProgressInput().parse({ ...dto, baseline })).toEqual({ ...dto, baseline });
    expect(() => projectProgressInput().parse({ ...dto, baseline: { ...baseline, extra: true } })).toThrow();
    expect(projectProgressInput().parse(dto)).toEqual(dto);
  });

  it('uses the strict six-field Remote input codec and enforces owner-only writes', async () => {
    const dto = record('项目甲', { checkDate: '2026-11-06' });
    expect(projectProgressInput().parse(dto)).toEqual(dto);
    expect(() => projectProgressInput().parse({ ...dto, updatedAt: 'not-an-input-field' })).toThrow();

    const calls = [];
    const store = { saveProjectProgress(input) { calls.push(input); return input; } };
    class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
    const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
    const guest = new Service({ invocation: { peer: { principal: { kind: 'guest' } } } }, store, {});
    await expect(guest.saveProjectProgress(dto)).rejects.toThrow('owner-required');
    expect(calls).toEqual([]);
    const owner = new Service({ invocation: { peer: { principal: { kind: 'owner' } } } }, store, {});
    expect(await owner.saveProjectProgress(dto)).toEqual(dto);
    expect(calls).toEqual([dto]);
  });

  it('merges preview edits against their baseline and rejects an overlapping stale edit', async () => {
    const adapter = createFixtureAdapter();
    const base = (await adapter.getWorkspace()).projectProgress.find((item) => item.projectName === '内容运营试验') ?? record('内容运营试验');
    const baseline = { checkDate: base.checkDate, lastProgressDate: base.lastProgressDate, lastProgressNote: base.lastProgressNote, businessStatus: base.businessStatus, statusReason: base.statusReason };
    await adapter.saveProjectProgress({ ...record('内容运营试验', { checkDate: '2026-11-12' }), baseline });
    await adapter.saveProjectProgress({ ...record('内容运营试验', { checkDate: '2026-11-12', businessStatus: 'paused', statusReason: '预览合并' }), baseline });
    const changed = { ...record('内容运营试验', { checkDate: '2026-11-13' }), baseline };
    await expect(adapter.saveProjectProgress(changed)).rejects.toThrow('project-progress-conflict');
    expect((await adapter.getWorkspace()).projectProgress.find((item) => item.projectName === '内容运营试验')).toMatchObject({ checkDate: '2026-11-12', businessStatus: 'paused' });
  });

  it('shows only recorded progress when no check date exists, and flags an actual due date', () => {
    const props = {
      cards: [{ id: 'a', title: '项目卡', projectName: '项目A', responsibleAgentId: null, metrics: [] }],
      agents: [], handoffs: [{ id: 'h1', cardId: 'a', goal: '项目卡最近的任务目标', execution: { status: 'failed' } }], projectProgress: [], busy: false, onSelectCard() {},
      onSaveProjectProgress: async () => true, onProjectProgressDraftDirtyChange() {},
      executionStatus: (status) => status, formatDate: () => '', query: '', onQueryChange() {},
    };
    const unconfigured = renderToStaticMarkup(React.createElement(ProjectOverview, props));
    expect(unconfigured).toContain('未记录');
    expect(unconfigured).not.toContain('暂无业务进展记录');
    expect(unconfigured).toContain('记录进展');
    expect(unconfigured).toContain('失败 1');
    expect(unconfigured).toContain('class="workspace-card-task-goal" title="项目卡最近的任务目标"');
    expect(unconfigured).not.toContain('到期需核对');

    const configured = renderToStaticMarkup(React.createElement(ProjectOverview, {
      ...props,
      projectProgress: [{ projectName: '项目A', checkDate: '2000-01-01', lastProgressDate: '1999-12-31', lastProgressNote: '验收完成', businessStatus: 'blocked', statusReason: '等待外部资料' }],
    }));
    expect(configured).toContain('到期需核对 · 2000-01-01');
    expect(configured).toContain('业务状态：阻塞');
    expect(configured).toContain('等待外部资料');
    expect(configured).toContain('最近进展 · 1999-12-31 · 验收完成');
  });

  it('keeps preview save exact by project name and limits records to existing named projects', async () => {
    const adapter = createFixtureAdapter();
    const input = record('内容运营试验', { checkDate: null, lastProgressDate: null, businessStatus: 'paused', statusReason: '暂缓排期' });
    const saved = await adapter.saveProjectProgress(input);
    expect(saved).toMatchObject(input);
    await expect(adapter.saveProjectProgress(record('内容运营试验 '))).rejects.toThrow('project-not-found');
    const after = await adapter.getWorkspace();
    expect(after.projectProgress.find((item) => item.projectName === '内容运营试验')).toMatchObject(input);
  });
});
