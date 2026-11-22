import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const documentsLookup = vi.hoisted(() => ({ fail: false }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execFile: (...args) => {
      if (documentsLookup.fail && args[0] === 'powershell.exe') {
        args.at(-1)(new Error('synthetic-documents-lookup-failed'), '');
        return undefined;
      }
      return actual.execFile(...args);
    },
  };
});

import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';

const temporary = [];
const databases = [];

afterEach(async () => {
  documentsLookup.fail = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const db of databases.splice(0)) db.close();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture({ withDocuments = false } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-default-location-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  const servedRoot = path.join(base, 'served');
  const archiveRoot = path.join(base, 'archive');
  const documentsDir = path.join(base, 'Documents');
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(archiveRoot)]);
  if (withDocuments) await fs.mkdir(documentsDir);
  for (const name of ['00-入口', '01-个人档案', '02-项目档案', '03-通用方法']) await fs.mkdir(path.join(archiveRoot, name));
  await fs.writeFile(path.join(archiveRoot, '00-入口', '00-开始这里.md'), '# synthetic archive entry');

  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workbench_cards(id TEXT PRIMARY KEY, title TEXT, project_name TEXT, responsible_agent_id TEXT, description TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE archive_workspace_card_sources(card_id TEXT, relative_path TEXT, label TEXT, binding_id TEXT, stable_key TEXT, created_at TEXT, PRIMARY KEY(card_id,relative_path,binding_id));`);
  const adapter = createArchiveWorkspace({ store: { db }, stateDir, servedRoot, documentsDir: withDocuments ? documentsDir : null, discoveryRoots: [archiveRoot], directoryPicker: async () => null });
  return { adapter, archiveRoot, base };
}

async function rejectOutsideTemporaryIo(base) {
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, 'lstat').mockImplementation(async (target, ...args) => {
    const resolved = path.resolve(String(target));
    if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) throw new Error('test-outside-temp-io-blocked');
    return lstat(target, ...args);
  });
  const mkdir = fs.mkdir.bind(fs);
  vi.spyOn(fs, 'mkdir').mockImplementation(async (target, ...args) => {
    const resolved = path.resolve(String(target));
    if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) throw new Error('test-outside-temp-io-blocked');
    return mkdir(target, ...args);
  });
}

async function failDefaultDocumentsLookup(base) {
  vi.stubEnv('USERPROFILE', base);
  vi.stubEnv('HOME', base);
  if (process.platform === 'win32') documentsLookup.fail = true;
  else vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('synthetic-documents-lookup-failed'), { code: 'EACCES' }));
  await rejectOutsideTemporaryIo(base);
}

describe.skipIf(!['win32', 'linux'].includes(process.platform))('archive workspace when default Documents lookup fails', () => {
  it('preserves discovery, manual binding and bound metadata without creating a fallback location', async () => {
    const { adapter, archiveRoot, base } = await fixture();
    await failDefaultDocumentsLookup(base);

    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null, bindingId: null, identityValid: true, linkedPathCount: 0, defaultLocation: null });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ suggestedLocation: archiveRoot, sections: [], directoryPickerAvailable: true });

    const beforeCreate = await fs.readdir(base);
    await expect(adapter.createArchiveLocation()).rejects.toThrow('archive-documents-folder-unavailable');
    await expect(fs.readdir(base)).resolves.toEqual(beforeCreate);

    await expect(adapter.bindArchiveLocation(archiveRoot)).resolves.toEqual({ root: archiveRoot });
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: archiveRoot, identityValid: true, defaultLocation: null });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ suggestedLocation: null, sections: expect.arrayContaining([
      expect.objectContaining({ id: 'entry' }),
      expect.objectContaining({ id: 'personal' }),
      expect.objectContaining({ id: 'projects' }),
      expect.objectContaining({ id: 'rules' }),
    ]), directoryPickerAvailable: true });
  });
});

describe('default archive initialization', () => {
  it('binds a complete starter archive with readable links and a next action', async () => {
    const { adapter } = await fixture({ withDocuments: true });
    const { defaultLocation: root } = await adapter.getArchiveLocation();
    await expect(Promise.all([adapter.createArchiveLocation(), adapter.createArchiveLocation()])).resolves.toEqual([
      { root, created: true }, { root, created: false },
    ]);
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root, identityValid: true });

    const start = '00-入口/00-开始这里.md';
    const project = '02-项目档案/示例项目';
    const entry = `${project}/00-项目入口.md`;
    const status = `${project}/02-计划与当前状态/当前状态.md`;
    const files = [start, '02-项目档案/README.md', entry, status, '03-通用方法/协作规则.md',
      `${project}/03-决策台账/决策台账.md`, `${project}/08-执行记录/README.md`];
    const documents = new Map();
    for (const file of files) documents.set(file, (await adapter.readArchiveDocument(file)).text);
    for (const [file, text] of documents) {
      expect(text).toMatch(/^# /);
      for (const [, relative] of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        expect(documents.has(path.posix.join(path.posix.dirname(file), relative))).toBe(true);
      }
    }
    expect(documents.get(start)).toContain('给新会话的接续指令');
    expect(documents.get(entry)).toContain('新会话接续');
    expect(documents.get(status)).toMatch(/下一步[\s\S]+验收条件/);
  });

  it('binds an existing archive without rewriting its files or adding missing templates', async () => {
    const { adapter } = await fixture({ withDocuments: true });
    const { defaultLocation: root } = await adapter.getArchiveLocation();
    const directory = path.join(root, '00-入口');
    const entry = path.join(directory, '00-开始这里.md');
    await fs.mkdir(directory, { recursive: true });
    const bytes = Buffer.from('# 我的档案\r\n保留原始换行\r\n');
    await fs.writeFile(entry, bytes);

    await expect(adapter.createArchiveLocation()).resolves.toEqual({ root, created: false });
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root, identityValid: true });
    await expect(fs.readFile(entry)).resolves.toEqual(bytes);
    await expect(fs.readdir(root)).resolves.toEqual(['00-入口']);
    await expect(fs.readdir(directory)).resolves.toEqual(['00-开始这里.md']);
  });

  it('leaves a failed initialization unbound and allows a clean retry', async () => {
    const { adapter } = await fixture({ withDocuments: true });
    const { defaultLocation: root } = await adapter.getArchiveLocation();
    const open = fs.open.bind(fs);
    const failure = vi.spyOn(fs, 'open').mockImplementation(async (file, ...args) => {
      const handle = await open(file, ...args);
      if (path.basename(file) === '决策台账.md') {
        const writeFile = handle.writeFile.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
          await writeFile('# 部分内容');
          throw Object.assign(new Error('synthetic write error'), { code: 'ENOSPC' });
        });
      }
      return handle;
    });
    await expect(adapter.createArchiveLocation()).rejects.toThrow('archive-template-initialization-failed');
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null });
    await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });

    failure.mockRestore();
    await expect(adapter.createArchiveLocation()).resolves.toEqual({ root, created: true });
  });
});
