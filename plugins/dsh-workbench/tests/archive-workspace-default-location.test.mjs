import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const documentsLookup = vi.hoisted(() => ({ fail: false, directory: null }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execFile: (...args) => {
      if (args[0] === 'powershell.exe' && (documentsLookup.fail || documentsLookup.directory)) {
        args.at(-1)(documentsLookup.fail ? new Error('synthetic-documents-lookup-failed') : null, documentsLookup.directory ?? '');
        return undefined;
      }
      return actual.execFile(...args);
    },
  };
});

import { createArchiveWorkspace } from '../src/host/archive-workspace.mjs';
import { advancePersonalArchive, buildPersonalArchiveFiles, parsePersonalArchiveDraft, personalArchiveQuestions } from '../src/shared/personal-archive.mjs';

const temporary = [];
const databases = [];

afterEach(async () => {
  documentsLookup.fail = false;
  documentsLookup.directory = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const db of databases.splice(0)) db.close();
  for (const folder of temporary.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function fixture({ withDocuments = false, withDiscovery = true } = {}) {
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
  const adapter = createArchiveWorkspace({ store: { db }, stateDir, servedRoot, documentsDir: withDocuments ? documentsDir : null, discoveryRoots: withDiscovery ? [archiveRoot] : [], directoryPicker: async () => null });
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
  it('keeps manual binding available and retries the default directory after a transient lookup failure', async () => {
    const { adapter, archiveRoot, base } = await fixture();
    await failDefaultDocumentsLookup(base);

    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null, bindingId: null, identityValid: true, linkedPathCount: 0, defaultLocation: null });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ suggestedLocation: archiveRoot, sections: [], directoryPickerAvailable: true });

    const beforeCreate = await fs.readdir(base);
    await expect(adapter.createArchiveLocation()).rejects.toThrow('archive-documents-folder-unavailable');
    await expect(fs.readdir(base)).resolves.toEqual(beforeCreate);

    await expect(adapter.bindArchiveLocation(archiveRoot)).resolves.toEqual({ root: archiveRoot, bindingId: expect.any(String) });
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: archiveRoot, identityValid: true, defaultLocation: null });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ suggestedLocation: null, sections: expect.arrayContaining([
      expect.objectContaining({ id: 'entry' }),
      expect.objectContaining({ id: 'personal' }),
      expect.objectContaining({ id: 'projects' }),
      expect.objectContaining({ id: 'rules' }),
    ]), directoryPickerAvailable: true });

    const recoveredDocuments = path.join(base, 'RecoveredDocuments');
    if (process.platform === 'win32') {
      documentsLookup.fail = false;
      documentsLookup.directory = recoveredDocuments;
    } else {
      vi.mocked(fs.readFile).mockResolvedValueOnce('XDG_DOCUMENTS_DIR="' + recoveredDocuments + '"\n');
    }
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({
      root: archiveRoot,
      identityValid: true,
      defaultLocation: path.join(recoveredDocuments, 'AI一人公司', '协作档案'),
    });
    await expect(fs.readdir(base)).resolves.toEqual(beforeCreate);
  });
});

describe('default archive initialization', () => {
  it('binds a complete starter archive with readable links and a next action', async () => {
    const { adapter } = await fixture({ withDocuments: true });
    const { defaultLocation: root } = await adapter.getArchiveLocation();
    const [created, reused] = await Promise.all([adapter.createArchiveLocation(), adapter.createArchiveLocation()]);
    expect(created).toEqual({ root, created: true, bindingId: expect.any(String) });
    expect(reused).toEqual({ root, created: false, bindingId: created.bindingId });
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root, identityValid: true, bindingId: created.bindingId });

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

    await expect(adapter.createArchiveLocation()).resolves.toEqual({ root, created: false, bindingId: expect.any(String) });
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
    await expect(adapter.createArchiveLocation()).resolves.toEqual({ root, created: true, bindingId: expect.any(String) });
  });

  it('creates a separate personal archive only when no archive is bound', async () => {
    const { adapter, base } = await fixture({ withDocuments: true });
    const input = parsePersonalArchiveDraft('```json\n{"background":"合成背景","preference":"先列清单","goal":"整理任务","status":"刚开始","bounds":"只用合成资料","project":"样例项目"}\n```');
    const result = await adapter.createPersonalArchive(input);
    expect(result).toMatchObject({ created: true, bindingId: expect.any(String) });
    expect(result.root).toBe(path.join(base, 'Documents', 'AI协作档案'));
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: result.root, bindingId: result.bindingId, identityValid: true });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ sections: expect.arrayContaining([
      expect.objectContaining({ id: 'entry' }), expect.objectContaining({ id: 'personal-rules' }), expect.objectContaining({ id: 'projects-v2' }),
    ]) });
    await expect(fs.readFile(path.join(result.root, '01-个人档案', '01-个人背景.md'), 'utf8')).resolves.toContain('合成背景');
    await expect(fs.readFile(path.join(result.root, '01-个人档案', '02-AI协作偏好.md'), 'utf8')).resolves.toContain('先列清单');
    await expect(fs.readFile(path.join(result.root, '04-项目档案', '当前任务', '02-当前状态.md'), 'utf8')).resolves.toContain('刚开始');
    await expect(fs.readFile(path.join(result.root, '04-项目档案', '当前任务', '01-任务背景与目标.md'), 'utf8')).resolves.toContain('只用合成资料');
    await expect(fs.readFile(path.join(result.root, '04-项目档案', '当前项目', '00-项目入口.md'), 'utf8')).resolves.toContain('样例项目');
    await expect(fs.readFile(path.join(result.root, '03-通用规则', '01-AI执行与交付规则.md'), 'utf8')).resolves.toContain('费用');
    await expect(adapter.createPersonalArchive(input)).rejects.toThrow('archive-personal-existing-binding');
    await expect(fs.readdir(path.join(base, 'Documents'))).resolves.toEqual(['AI协作档案']);
  });

  it('rejects invalid personal fields before touching the Documents folder', async () => {
    const { adapter, base } = await fixture({ withDocuments: true });
    await expect(adapter.createPersonalArchive({ goal: 'x'.repeat(601) })).rejects.toThrow('archive-personal-input-invalid');
    await expect(fs.readdir(path.join(base, 'Documents'))).resolves.toEqual([]);
    await expect(adapter.getArchiveLocation()).resolves.toMatchObject({ root: null });
  });

  it('keeps the archive unbound and removes only generated files if recording the creation receipt fails', async () => {
    const { adapter, base } = await fixture({ withDocuments: true });
    const documents = path.join(base, 'Documents');
    const generated = path.join(documents, 'AI协作档案');
    const beforeBind = vi.fn(async bindingId => {
      expect(bindingId).toEqual(expect.any(String));
      expect(await adapter.getArchiveLocation()).toMatchObject({ root: null });
      expect(await fs.readFile(path.join(generated, '00-入口', '00-开始这里.md'), 'utf8')).toContain('个人协作档案');
      throw new Error('synthetic receipt disk failure');
    });
    await expect(adapter.createPersonalArchive({ goal: '合成目标' }, { beforeBind })).rejects.toThrow('synthetic receipt disk failure');
    expect(beforeBind).toHaveBeenCalledOnce();
    expect(await adapter.getArchiveLocation()).toMatchObject({ root: null });
    expect(await fs.readdir(documents)).toEqual([]);
  });

  it('binds separate projects and tasks with readable sources and verified cross-references', async () => {
    const { adapter, base } = await fixture({ withDocuments: true });
    const draft = { background: '合成背景', preference: '先给结论', bounds: '只使用合成资料', projects: [
      { name: '../发布[一期]', scope: '只支持桌面', status: '候选已打包', nextStep: '进行安装检查', decisions: '发布仅限桌面', evidence: '已生成候选 123',
        acceptance: '首装后能保存一条交办', deployment: '已核实适用 Windows 桌面宿主', verification: '隔离安装已检查，正式发布待确认' },
      { name: '内容项目', scope: '帮助文档', status: '已核对术语', nextStep: '撰写首篇说明', deployment: '  ' },
    ], tasks: [
      { name: '检查', goal: '核对安装步骤', status: '下载已核对', nextStep: '核对首次启动', projectIndex: 1, evidence: '已读回本机样例',
        acceptance: '三步均可按说明完成', materials: '上一版安装说明', constraints: '只检查桌面宿主', openQuestions: '默认安装路径待核对' },
      { name: '检查', goal: '核对说明用词', status: '第 1 版已读', nextStep: '确认名词', projectIndex: 2, decisions: '采用原名称' },
      { name: '独立事项', goal: '整理参考列表', status: '', nextStep: '', projectIndex: null },
    ] };
    const parsed = parsePersonalArchiveDraft(JSON.stringify(draft));
    expect(parsed).toEqual({ ...draft, projects: [draft.projects[0], { ...draft.projects[1], deployment: '' }] });
    const first = '04-项目档案/项目-01-发布-一期';
    const second = '04-项目档案/项目-02-内容项目';
    const firstTask = '02-任务档案/任务-01-检查';
    const secondTask = '02-任务档案/任务-02-检查';
    const generated = buildPersonalArchiveFiles(parsed);
    for (const [file, contents] of Object.entries(generated)) {
      expect(file.split('/')).not.toContain('..');
      for (const [, target] of contents.matchAll(/\]\(([^)]+)\)/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
        expect(Object.hasOwn(generated, resolved), `${file} -> ${target}`).toBe(true);
      }
    }
    await expect(adapter.createPersonalArchive({ ...parsed, tasks: [{ ...parsed.tasks[0], projectIndex: 3 }] })).rejects.toThrow('archive-personal-input-invalid');
    await expect(fs.readdir(path.join(base, 'Documents'))).resolves.toEqual([]);
    const result = await adapter.createPersonalArchive(parsed);
    const read = async relativePath => (await adapter.readArchiveDocument(relativePath)).text;
    expect(await read(`${first}/00-项目入口.md`)).toContain(`../../${firstTask}/00-任务入口.md`);
    expect(await read(`${first}/00-项目入口.md`)).not.toContain(secondTask);
    expect(await read(`${second}/00-项目入口.md`)).toContain(`../../${secondTask}/00-任务入口.md`);
    expect(await read(`${first}/02-项目当前状态.md`)).toContain('进行安装检查');
    expect(await read(`${first}/03-项目决定记录.md`)).toContain('发布仅限桌面');
    expect(await read(`${first}/04-需求与验收.md`)).toContain('首装后能保存一条交办');
    expect(await read(`${first}/05-技术与部署.md`)).toContain('已核实适用 Windows 桌面宿主');
    expect(await read(`${first}/06-测试与发布.md`)).toContain('正式发布待确认');
    expect(await read(`${first}/00-项目入口.md`)).toContain('[测试与发布](06-测试与发布.md)');
    expect(Object.keys(generated).filter(file => file.startsWith(`${second}/`))).toHaveLength(4);
    expect(await read(`${first}/07-执行记录/01-建档前执行记录.md`)).toContain('已生成候选 123');
    expect(await read(`${firstTask}/01-任务背景与目标.md`)).toContain('## 完成标准\n\n三步均可按说明完成');
    expect(await read(`${firstTask}/01-任务背景与目标.md`)).toContain('## 已有资料\n\n上一版安装说明');
    expect(await read(`${firstTask}/01-任务背景与目标.md`)).toContain('## 限制与要求\n\n只检查桌面宿主');
    expect(await read(`${firstTask}/02-当前状态.md`)).toContain('## 待确认项\n\n默认安装路径待核对');
    expect(await read(`${firstTask}/04-执行记录.md`)).toContain('已读回本机样例');
    expect(await read(`${secondTask}/03-已确认决定.md`)).toContain('采用原名称');
    expect(await read('02-任务档案/任务-03-独立事项/00-任务入口.md')).toContain('所属项目：独立或待确认');
    expect(await read('04-项目档案/00-跨项目现状.md')).not.toContain('候选已打包');
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ sections: expect.arrayContaining([
      expect.objectContaining({ id: 'tasks' }), expect.objectContaining({ id: 'projects-v2' }),
    ]) });
    expect(result.created).toBe(true);
    await expect(adapter.createPersonalArchive(parsed)).rejects.toThrow('archive-personal-existing-binding');
  });

  it('creates thirteen linked anchors, plus five task and four project files when supplied', () => {
    const anchors = buildPersonalArchiveFiles({});
    expect(Object.keys(anchors)).toHaveLength(13);
    const complete = buildPersonalArchiveFiles({ background: '合成背景', preference: '先列清单', goal: '合成任务', project: '合成]项目\n第二行' });
    expect(Object.keys(complete)).toHaveLength(22);
    for (const [file, contents] of Object.entries(complete)) {
      for (const [, target] of contents.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
        expect(Object.hasOwn(complete, resolved), `${file} -> ${target}`).toBe(true);
      }
    }
    expect(complete['01-个人档案/01-个人背景.md']).toContain('合成背景');
    expect(complete['01-个人档案/01-个人背景.md']).not.toContain('先列清单');
    expect(complete['01-个人档案/02-AI协作偏好.md']).toContain('先列清单');
    expect(complete['01-个人档案/02-AI协作偏好.md']).not.toContain('合成背景');
    expect(complete['04-项目档案/当前任务/02-当前状态.md']).toContain('（待补充）');
    expect(complete['00-入口/03-项目索引.md']).toContain('[当前项目](../04-项目档案/当前项目/00-项目入口.md)');
  });

  it('keeps all six intake answers local until the final preview state', () => {
    let answers = Object.fromEntries(personalArchiveQuestions.map(({ key }) => [key, '']));
    let draft = null;
    for (let step = 0; step < personalArchiveQuestions.length; step += 1) {
      const result = advancePersonalArchive(answers, step, step === 2 ? '' : `第${step + 1}项合成答案`);
      answers = result.answers;
      draft = result.draft;
      expect(draft === null).toBe(step < personalArchiveQuestions.length - 1);
    }
    expect(draft).toMatchObject({ background: '第1项合成答案', preference: '第2项合成答案', goal: '', status: '第4项合成答案' });
    expect(Object.keys(buildPersonalArchiveFiles(draft))).toHaveLength(17);
  });

  it('accepts only supported paste fields and retains explicit boundaries without a task', () => {
    const raw = { background: null, preference: ' 简短汇报 ', goal: '', status: '', bounds: '不擅自外发', project: '' };
    const draft = parsePersonalArchiveDraft(JSON.stringify(raw));
    expect(draft).toEqual({ ...raw, background: '', preference: '简短汇报' });
    const fenced = '```json\n' + JSON.stringify(raw) + '\n```';
    expect(parsePersonalArchiveDraft('这是草稿：\n' + fenced + '\n请先核对。')).toEqual(draft);
    expect(Object.keys(buildPersonalArchiveFiles(draft))).toHaveLength(13);
    expect(buildPersonalArchiveFiles(draft)['03-通用规则/01-AI执行与交付规则.md']).toContain('不擅自外发');
    for (const malformed of ['[{}]', '{}', '{"goal":', '说明\n' + JSON.stringify(raw), '两个草稿：\n' + fenced + '\n' + fenced,
      JSON.stringify({ ...raw, path: '不属于草稿字段' }), JSON.stringify({ ...raw, goal: ['工作'] }),
      JSON.stringify({ ...raw, goal: '字'.repeat(601) })]) {
      expect(parsePersonalArchiveDraft(malformed)).toBeNull();
    }
  });

  it('opens repairable draft issues for review while still rejecting them at save', () => {
    const work = { name: '样例 A', status: '', scope: '', nextStep: '' };
    const task = { name: '样例任务', goal: '', status: '', nextStep: '', projectIndex: 1 };
    const input = { background: '', preference: '', bounds: '', projects: [work], tasks: [task] };
    expect(parsePersonalArchiveDraft(JSON.stringify(input))).toEqual(input);
    for (const incomplete of [
      { ...input, projects: [work, { ...work, name: '样例 ａ' }] },
      { ...input, tasks: [{ ...task, name: '', projectIndex: 2 }] },
      { ...input, projects: [] },
      { ...input, projects: [{ ...work, name: '' }] },
    ]) {
      const json = JSON.stringify(incomplete);
      expect(parsePersonalArchiveDraft(json)).toBeNull();
      expect(parsePersonalArchiveDraft(json, { forReview: true })).toEqual(incomplete);
    }
    const unexpected = { ...input, tasks: [{ ...task, path: '../陌生目录' }] };
    expect(parsePersonalArchiveDraft(JSON.stringify(unexpected), { forReview: true })).toBeNull();
  });

  it('protects an existing binding and an occupied destination', async () => {
    const { adapter, base, archiveRoot } = await fixture({ withDocuments: true });
    const entry = path.join(archiveRoot, '00-入口', '00-开始这里.md');
    const original = await fs.readFile(entry);
    await adapter.bindArchiveLocation(archiveRoot);
    await expect(adapter.createPersonalArchive({ goal: '合成目标' })).rejects.toThrow('archive-personal-existing-binding');
    await expect(fs.readFile(entry)).resolves.toEqual(original);
    await expect(fs.readdir(path.join(base, 'Documents'))).resolves.toEqual([]);

    const unbound = await fixture({ withDocuments: true });
    const occupiedRoot = path.join(unbound.base, 'Documents', 'AI协作档案');
    await fs.mkdir(occupiedRoot);
    const sentinel = path.join(occupiedRoot, '保留.md');
    await fs.writeFile(sentinel, '合成占位');
    await expect(unbound.adapter.createPersonalArchive({ goal: '合成目标' })).rejects.toThrow('archive-personal-destination-exists');
    await expect(fs.readFile(sentinel, 'utf8')).resolves.toBe('合成占位');
  });

  it('discovers the newer directory layout while leaving the legacy layout available', async () => {
    const { adapter, base, archiveRoot } = await fixture({ withDocuments: true, withDiscovery: false });
    const root = path.join(base, 'Documents', 'AI协作档案');
    for (const directory of ['00-入口', '01-个人档案', '03-通用规则', '04-项目档案']) await fs.mkdir(path.join(root, directory), { recursive: true });
    await fs.writeFile(path.join(root, '00-入口', '00-开始这里.md'), '# 合成入口');
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ suggestedLocation: root });
    await expect(adapter.bindArchiveLocation(archiveRoot)).resolves.toMatchObject({ root: archiveRoot });
    await expect(adapter.getArchiveOverview()).resolves.toMatchObject({ sections: expect.arrayContaining([
      expect.objectContaining({ id: 'rules', relativePath: '03-通用方法' }),
    ]) });
  });
});
