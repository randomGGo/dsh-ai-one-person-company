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

async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-default-location-'));
  temporary.push(base);
  const stateDir = path.join(base, 'state');
  const servedRoot = path.join(base, 'served');
  const archiveRoot = path.join(base, 'archive');
  await Promise.all([fs.mkdir(stateDir), fs.mkdir(servedRoot), fs.mkdir(archiveRoot)]);
  for (const name of ['00-入口', '01-个人档案', '02-项目档案', '03-通用方法']) await fs.mkdir(path.join(archiveRoot, name));
  await fs.writeFile(path.join(archiveRoot, '00-入口', '00-开始这里.md'), '# synthetic archive entry');

  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE workbench_cards(id TEXT PRIMARY KEY, title TEXT, project_name TEXT, responsible_agent_id TEXT, description TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE TABLE archive_workspace_card_sources(card_id TEXT, relative_path TEXT, label TEXT, binding_id TEXT, stable_key TEXT, created_at TEXT, PRIMARY KEY(card_id,relative_path,binding_id));`);
  const adapter = createArchiveWorkspace({ store: { db }, stateDir, servedRoot, discoveryRoots: [archiveRoot], directoryPicker: async () => null });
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
