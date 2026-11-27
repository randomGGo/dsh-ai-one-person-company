import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createGenericArchive } from '../src/host/generic-archive.mjs';

const temporary = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture({ binding = { root: null, identityValid: true } } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'generic-archive-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  await fs.mkdir(stateDir);
  const handoffs = [{ id: 'task-1', goal: '合成目标 C:\\synthetic\\private', cardId: 'card-1', createdAt: '2026-11-27T00:00:00.000Z', execution: { status: 'completed', error: 'C:\\synthetic\\private' } }];
  const cards = [{ id: 'card-1', projectName: '合成项目' }];
  const progress = [{ projectName: '合成项目', businessStatus: 'paused', lastProgressDate: '2026-11-26', lastProgressNote: '合成进展', statusReason: '' }];
  const targets = [{ id: 'target-1', status: 'pending_attribution', goal: '待归属长目标，不复制全文' }];
  const store = {
    listHandoffs: () => handoffs,
    listCards: () => cards,
    listProjectProgress: () => progress,
    listUnassignedTargets: ({ includeHandoffIds } = {}) => targets.map(target => includeHandoffIds ? target : { ...target, handoffId: undefined }),
    getHandoff: (id) => handoffs.find((item) => item.id === id) ?? null,
  };
  const currentBinding = { ...binding };
  const archiveWorkspace = {
    getArchiveLocation: async () => currentBinding,
    createPersonalArchive: vi.fn(async () => ({ root: path.join(base, 'personal'), created: true, bindingId: 'personal-fixture' })),
  };
  return { base, stateDir, store, handoffs, targets, currentBinding, archiveWorkspace, service: createGenericArchive({ store, stateDir, archiveWorkspace }) };
}

describe('generic collaboration archive', () => {
  it('creates a local Markdown projection when no archive is bound and refreshes task and project state', async () => {
    const { service, stateDir } = await fixture();
    const state = await service.getState();
    expect(state.status).toBe('ready');
    const taskFile = state.files.find((item) => item.path.startsWith('02-任务档案/'));
    expect(taskFile).toBeTruthy();
    expect(taskFile.title).toBe('任务 合成目标 [本机路径已省略]');
    const task = await service.previewFile({ path: taskFile.path });
    expect(task.content).toContain('任务编号：task-1');
    expect(task.content).toContain('合成目标');
    expect(task.content).toContain('[本机路径已省略]');
    expect(task.content).not.toContain('synthetic\\private');
    expect(task.content).not.toContain('异常：');
    const project = state.files.find((item) => item.path.startsWith('02-项目档案/'));
    const projectContent = (await service.previewFile({ path: project.path })).content;
    expect(projectContent).toContain('业务状态：暂停');
    expect(projectContent).not.toContain('合成进展');
    const taskIndex = (await service.previewFile({ path: '00-入口/02-任务索引.md' })).content;
    expect(taskIndex).toContain('../02-任务档案/');
    expect(state.preference).toBe('');
    expect((await service.previewFile({ path: '01-个人档案/02-AI协作偏好.md' })).content).toContain('尚未保存长期偏好');
    expect((await service.previewFile({ path: '00-入口/04-待归属目标.md' })).content).toContain('target-1');
    expect(await fs.stat(path.join(stateDir, 'generic-collaboration-archive', 'README.md'))).toBeTruthy();
    await expect(service.previewFile({ path: '../outside.md' })).rejects.toThrow('generic-archive-file-invalid');
  });

  it('projects saved targets into the correct task and project stages without listing created tasks twice', async () => {
    const { service, targets } = await fixture();
    const pendingFile = '00-入口/04-待归属目标.md';
    const state = await service.getState();
    expect(state.files.find(file => file.path === pendingFile)?.title).toBe('待安排的目标');
    expect((await service.previewFile({ path: 'README.md' })).content).toContain(`[待安排的目标](${pendingFile})`);
    const projectFile = state.files.find(file => file.path.startsWith('02-项目档案/')).path;
    const read = async path => (await service.previewFile({ path })).content;
    expect(await read(pendingFile)).toContain('待选业务卡片');
    expect(await read(projectFile)).not.toContain('待安排的目标');

    Object.assign(targets[0], { cardId: 'card-1', status: 'associated' });
    targets.push({ id: 'target-2', cardId: 'card-1', handoffId: 'task-1', status: 'associated', goal: '已进入任务的独立标题' });
    targets.push({ id: 'target-3', status: 'pending_attribution', goal: '整理记录 密码：synthetic-example-token' });
    await service.getState();
    const pending = await read(pendingFile);
    expect(pending).toContain('待创建任务 · 合成项目');
    expect(pending).toContain('待选业务卡片');
    expect(pending).toContain('密码：[已省略]');
    expect(pending).not.toMatch(/target-2|synthetic-example-token|associated|pending_attribution/u);
    const project = await read(projectFile);
    expect(project).toContain('target-1');
    expect(project).not.toMatch(/target-2|target-3/u);
    expect(project).toContain('task-1');
    expect(await read('01-个人档案/03-使用习惯观察.md')).toContain('已保存的目标：3\n- 待安排的目标：2');
    expect(await read('01-个人档案/02-AI协作偏好.md')).toContain('尚未保存长期偏好');
  });

  it('leaves an uncreated generic archive empty when a usable personal archive is bound', async () => {
    const { service, stateDir } = await fixture({ binding: { root: 'C:\\synthetic\\personal', bindingId: 'synthetic', identityValid: true } });
    expect(await service.getState()).toEqual({ status: 'empty', files: [], preference: '' });
    await expect(fs.stat(path.join(stateDir, 'generic-collaboration-archive'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the local archive as the source after a personal archive is bound', async () => {
    const { service, handoffs, currentBinding } = await fixture();
    const initial = await service.getState();
    const oldTask = initial.files.find((item) => item.path.startsWith('02-任务档案/'));
    const oldProject = initial.files.find((item) => item.path.startsWith('02-项目档案/'));
    handoffs.push({ id: 'task-late', goal: '未写入通用副本的后续任务', cardId: 'card-1', createdAt: '2026-11-27T01:00:00.000Z', execution: { status: 'completed' } });
    Object.assign(currentBinding, { root: 'C:\\synthetic\\personal', bindingId: 'synthetic', identityValid: true });
    expect(await service.recordUsage({ handoffId: 'task-late', source: 'manual' })).toEqual({ recorded: false, reason: 'personal-archive-bound' });
    await service.savePreference({ preference: '仅更新我明确确认的偏好' });
    const bound = await service.getState();
    expect(bound.status).toBe('ready');
    expect(bound.files.some((item) => item.path === oldTask.path)).toBe(true);
    expect(bound.files.some((item) => item.title.includes('task-late'))).toBe(false);
    expect((await service.previewFile({ path: oldProject.path })).content).toContain('项目 合成项目');
  });

  it('stores only explicitly saved preference and records successful handoff usage once', async () => {
    const { service } = await fixture();
    await service.getState();
    expect(await service.recordUsage({ handoffId: 'task-1', source: 'ceo' })).toEqual({ recorded: true, duplicate: false });
    expect(await service.recordUsage({ handoffId: 'task-1', source: 'ceo' })).toEqual({ recorded: true, duplicate: true });
    expect(await service.recordUsage({ handoffId: 'task-1', source: 'manual' })).toEqual({ recorded: true, duplicate: true });
    expect((await service.previewFile({ path: '01-个人档案/03-使用习惯观察.md' })).content).toContain('CEO 交办成功保存：1 次');
    expect((await service.previewFile({ path: '01-个人档案/03-使用习惯观察.md' })).content).toContain('手动交办成功保存：0 次');
    const saved = await service.savePreference({ preference: '请用中文汇报' });
    expect(saved).toEqual({ saved: true, preference: '请用中文汇报' });
    expect((await service.previewFile({ path: '01-个人档案/02-AI协作偏好.md' })).content).toContain('请用中文汇报');
    expect((await service.previewFile({ path: '01-个人档案/03-使用习惯观察.md' })).content).toContain('仅表示观察');
  });

  it('creates a generic fallback for a missing or unreadable bound archive and never auto-creates a personal archive', async () => {
    const { service, archiveWorkspace } = await fixture({ binding: { root: 'C:\\synthetic\\lost', bindingId: 'bad', identityValid: false } });
    expect((await service.getState()).status).toBe('ready');
    expect(archiveWorkspace.createPersonalArchive).not.toHaveBeenCalled();
  });

  it('passes personal archive data to the existing workspace service only when explicitly called', async () => {
    const { service, archiveWorkspace } = await fixture();
    const input = { background: 'b', preference: null, goal: '', status: 's', bounds: null, project: 'p' };
    expect(await service.createPersonalArchive(input)).toEqual(expect.objectContaining({ created: true, bindingId: 'personal-fixture' }));
    expect(archiveWorkspace.createPersonalArchive).toHaveBeenCalledOnce();
    await expect(service.createPersonalArchive({ ...input, extra: 'x' })).rejects.toThrow('personal-archive-input-invalid');
  });
});
