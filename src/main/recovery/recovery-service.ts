import { lstat, open, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { RECOVERY_SCOPES, type RecoveryDataAdapter, type RecoveryManifest, type RecoveryMode, type RecoveryRecord, type RecoveryScope, type RecoverySummary } from '../../shared/recovery-types';

export const RECOVERY_FILENAME = '恢复清单.json';
export const RECOVERY_FORMAT_VERSION = 2;
export const MAX_RECOVERY_MANIFEST_BYTES = 16 * 1024 * 1024;

export class RecoveryError extends Error {
  constructor(message: string, readonly code: 'invalid' | 'incompatible' | 'not-found' | 'confirmation-required' = 'invalid') {
    super(message);
    this.name = 'RecoveryError';
  }
}

function safeArchivePath(root: string): string {
  if (!path.isAbsolute(root) || root.trim() !== root) throw new RecoveryError('档案目录必须是绝对路径');
  return path.join(path.resolve(root), RECOVERY_FILENAME);
}

function fileIdentity(stat: { dev: number; ino: number; nlink: number; size: number; mtimeMs: number }): string {
  return `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.size}:${stat.mtimeMs}`;
}

function timestampIsValid(value: string): boolean {
  return Boolean(value) && Number.isFinite(Date.parse(value));
}

function assertUniqueRecords(records: RecoveryRecord[]): void {
  const ids = new Set<string>();
  for (const record of records) {
    const key = `${record.type}\0${record.id}`;
    if (ids.has(key)) throw new RecoveryError(`恢复清单包含重复编号：${record.type}/${record.id}`);
    ids.add(key);
  }
}

function validateScopes(scopes: RecoveryScope[]): RecoveryScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => !RECOVERY_SCOPES.includes(scope))) {
    throw new RecoveryError('请选择至少一个有效恢复范围');
  }
  return [...new Set(scopes)];
}

function validateRecords(records: RecoveryRecord[]): void {
  if (!Array.isArray(records)) throw new RecoveryError('恢复记录格式无效');
  for (const record of records) {
    if (!record || typeof record !== 'object' || typeof record.type !== 'string' || typeof record.id !== 'string' || !record.id) {
      throw new RecoveryError('恢复记录缺少类型或稳定编号');
    }
  }
}

export function createManifest(input: {
  archiveId: string;
  generatedAt?: string;
  coverage: RecoveryScope[];
  records: RecoveryRecord[];
}): RecoveryManifest {
  validateScopes(input.coverage);
  validateRecords(input.records);
  assertUniqueRecords(input.records);
  if (!input.archiveId.trim()) throw new RecoveryError('档案编号不能为空');
  return {
    format: 'dsh-workbench-recovery',
    formatVersion: input.coverage.includes('agent-instructions') ? RECOVERY_FORMAT_VERSION : 1,
    archiveId: input.archiveId,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    coverage: [...new Set(input.coverage)],
    records: input.records,
  };
}

export function readManifestSnapshot(root: string) {
  return readManifestSnapshotFile(safeArchivePath(root));
}

async function readManifestSnapshotFile(file: string): Promise<{
  manifest: RecoveryManifest;
  digest: string;
  legacyBytes: Buffer | null;
  summary: { archiveId: string; generatedAt: string; coverage: RecoveryScope[]; records: number; unresolved: number };
}> {
  let raw: Buffer;
  let handle;
  try {
    const rootInfo = await lstat(path.dirname(file));
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new RecoveryError('协作档案目录必须是本地普通目录');
    const before = await lstat(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_RECOVERY_MANIFEST_BYTES) throw new RecoveryError('恢复清单不是普通文件或超过大小限制');
    handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    const during = await lstat(file);
    if (!opened.isFile() || opened.nlink !== 1 || fileIdentity(before) !== fileIdentity(opened) || fileIdentity(before) !== fileIdentity(during)) throw new RecoveryError('恢复清单在打开期间发生变化');
    raw = await handle.readFile();
    const afterRead = await handle.stat();
    const afterPath = await lstat(file);
    if (raw.byteLength > MAX_RECOVERY_MANIFEST_BYTES || fileIdentity(before) !== fileIdentity(afterRead) || fileIdentity(before) !== fileIdentity(afterPath)) throw new RecoveryError('恢复清单在读取期间发生变化');
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new RecoveryError('目录中没有恢复清单；Markdown 仍可阅读，需先生成清单', 'not-found');
    throw error;
  }
  await handle?.close();
  let parsed: unknown;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch { throw new RecoveryError('恢复清单 JSON 已损坏'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new RecoveryError('恢复清单格式无效');
  const source = parsed as Partial<RecoveryManifest>;
  if (source.format && source.format !== 'dsh-workbench-recovery') throw new RecoveryError('无法识别恢复清单格式');
  if (source.formatVersion !== undefined && !Number.isInteger(source.formatVersion)) throw new RecoveryError('恢复清单版本字段无效');
  const manifest = {
    ...source,
    format: 'dsh-workbench-recovery' as const,
    formatVersion: source.formatVersion ?? 1,
    archiveId: typeof source.archiveId === 'string' ? source.archiveId : '',
    generatedAt: typeof source.generatedAt === 'string' ? source.generatedAt : '',
    coverage: Array.isArray(source.coverage) ? source.coverage : [],
    records: Array.isArray(source.records) ? source.records : [],
  } as RecoveryManifest;
  if (manifest.formatVersion > RECOVERY_FORMAT_VERSION || manifest.formatVersion < 1) throw new RecoveryError('恢复清单版本不兼容，请更新插件后再恢复', 'incompatible');
  const legacy = !source.format || source.formatVersion === undefined || !manifest.archiveId
    || !timestampIsValid(manifest.generatedAt) || !manifest.coverage.length || !Array.isArray(source.records)
    || manifest.records.some(item => !item || typeof item !== 'object' || typeof item.type !== 'string' || !item.type
      || typeof item.id !== 'string' || !item.id || typeof item.updatedAt !== 'string');
  if (!manifest.coverage.length) manifest.coverage = [...new Set(manifest.records.map((item) => {
    if (!item || typeof item !== 'object' || typeof item.type !== 'string') return null;
    return scopeForType(item.type);
  }).filter((scope): scope is RecoveryScope => scope !== null))];
  if (manifest.coverage.some((scope) => !RECOVERY_SCOPES.includes(scope))
    || (manifest.formatVersion === 1 && manifest.coverage.includes('agent-instructions'))) throw new RecoveryError('恢复清单覆盖范围无效');
  manifest.records = manifest.records.map((item, index) => {
    if (!item || typeof item !== 'object') return { type: 'unknown', id: `unidentified-${index}`, updatedAt: '', value: item };
    const type = typeof item.type === 'string' && item.type ? item.type : 'unknown';
    const id = typeof item.id === 'string' && item.id ? item.id : `unidentified-${index}`;
    const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : '';
    return { ...item, type, id, updatedAt };
  });
  assertUniqueRecords(manifest.records);
  return {
    manifest,
    digest: createHash('sha256').update(raw).digest('hex'),
    legacyBytes: legacy ? raw : null,
    summary: {
      archiveId: manifest.archiveId,
      generatedAt: manifest.generatedAt,
      coverage: manifest.coverage,
      records: manifest.records.length,
      unresolved: manifest.records.filter((item) => !timestampIsValid(item.updatedAt) || item.id.startsWith('unidentified-')).length,
    },
  };
}

async function preserveLegacyManifest(file: string, snapshot: Awaited<ReturnType<typeof readManifestSnapshotFile>>): Promise<void> {
  if (!snapshot.legacyBytes) return;
  const preserved = path.join(path.dirname(file), `恢复清单.原始-${snapshot.digest}.json`);
  try {
    await writeFile(preserved, snapshot.legacyBytes, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await readManifestSnapshotFile(preserved)).digest !== snapshot.digest) throw new RecoveryError('原始恢复清单副本与当前档案不符');
  }
}

export async function readManifest(root: string): Promise<RecoveryManifest> {
  return (await readManifestSnapshot(root)).manifest;
}

export async function writeManifest(root: string, manifest: RecoveryManifest, options: {
  expectedDigest?: string | null;
  verifyBinding?: () => Promise<boolean>;
} = {}): Promise<void> {
  validateScopes(manifest.coverage);
  validateRecords(manifest.records);
  assertUniqueRecords(manifest.records);
  const file = safeArchivePath(root);
  const rootInfo = await lstat(path.dirname(file)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!rootInfo || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new RecoveryError('已绑定的协作档案目录不存在或不是普通目录');
  const previous = await lstat(file).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (previous && (!previous.isFile() || previous.isSymbolicLink() || previous.nlink !== 1 || previous.size > MAX_RECOVERY_MANIFEST_BYTES)) throw new RecoveryError('现有恢复清单不是普通文件或超过大小限制');
  const matchesPreview = Object.hasOwn(options, 'expectedDigest');
  const snapshot = matchesPreview && previous ? await readManifestSnapshotFile(file) : null;
  if (matchesPreview && (snapshot?.digest ?? null) !== options.expectedDigest) throw new RecoveryError('恢复清单在预览后发生变化');
  if (options.verifyBinding && await options.verifyBinding() !== true) throw new RecoveryError('协作档案绑定已变化');
  const rootIdentity = `${rootInfo.dev}:${rootInfo.ino}`;
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const contents = `${JSON.stringify(manifest, null, 2)}\n`;
    if (Buffer.byteLength(contents, 'utf8') > MAX_RECOVERY_MANIFEST_BYTES) throw new RecoveryError('恢复清单超过大小限制');
    await writeFile(temp, contents, { encoding: 'utf8', flag: 'wx' });
    const tempInfo = await lstat(temp);
    if (!tempInfo.isFile() || tempInfo.isSymbolicLink() || tempInfo.nlink !== 1) throw new RecoveryError('临时恢复清单不是普通文件');
    const rootAfter = await lstat(path.dirname(file));
    if (!rootAfter.isDirectory() || rootAfter.isSymbolicLink() || `${rootAfter.dev}:${rootAfter.ino}` !== rootIdentity) throw new RecoveryError('协作档案目录在写入期间发生变化');
    const current = await lstat(file).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if ((previous === null) !== (current === null) || (previous && current && fileIdentity(previous) !== fileIdentity(current))
      || (current && (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1))) throw new RecoveryError('现有恢复清单在写入期间发生变化');
    if (snapshot) await preserveLegacyManifest(file, snapshot);
    if (matchesPreview) {
      const currentDigest = current ? (await readManifestSnapshotFile(file)).digest : null;
      if (currentDigest !== options.expectedDigest) throw new RecoveryError('恢复清单在预览后发生变化');
    }
    if (options.verifyBinding && await options.verifyBinding() !== true) throw new RecoveryError('协作档案绑定已变化');
    await rename(temp, file);
  } catch (error) {
    const { rm } = await import('node:fs/promises');
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function sameRecordContent(left: RecoveryRecord, right: RecoveryRecord): boolean {
  return left.relativePath === right.relativePath && isDeepStrictEqual(left.value, right.value);
}

export function planIncremental(local: RecoveryRecord[], incoming: RecoveryRecord[]) {
  validateRecords(local);
  validateRecords(incoming);
  assertUniqueRecords(local);
  assertUniqueRecords(incoming);
  const localById = new Map(local.map((record) => [`${record.type}\0${record.id}`, record]));
  const importRecords: RecoveryRecord[] = [];
  const conflicts: RecoveryRecord[] = [];
  const keptLocal: RecoveryRecord[] = [];
  let skipped = 0;
  for (const record of incoming) {
    const key = `${record.type}\0${record.id}`;
    const current = localById.get(key);
    if (!current) {
      if (!timestampIsValid(record.updatedAt)) { conflicts.push(record); skipped++; }
      else importRecords.push(record);
      continue;
    }
    if (!timestampIsValid(record.updatedAt) || !timestampIsValid(current.updatedAt)) { conflicts.push(record); keptLocal.push(current); skipped++; continue; }
    const incomingTime = Date.parse(record.updatedAt);
    const localTime = Date.parse(current.updatedAt);
    if (incomingTime > localTime) importRecords.push(record);
    else if (incomingTime < localTime) keptLocal.push(current);
    else if (sameRecordContent(record, current)) keptLocal.push(current);
    else { conflicts.push(record); keptLocal.push(current); }
  }
  return { importRecords, conflicts, keptLocal, skipped };
}

export function planOverwrite(local: RecoveryRecord[], incoming: RecoveryRecord[]) {
  validateRecords(local);
  validateRecords(incoming);
  assertUniqueRecords(local);
  assertUniqueRecords(incoming);
  const localById = new Map(local.map((record) => [`${record.type}\0${record.id}`, record]));
  const importRecords: RecoveryRecord[] = [];
  const conflicts: RecoveryRecord[] = [];
  const keptIds = new Set<string>();
  let skipped = 0;
  for (const record of incoming) {
    const current = localById.get(`${record.type}\0${record.id}`);
    if (!timestampIsValid(record.updatedAt) || (current && !timestampIsValid(current.updatedAt))) {
      conflicts.push(record);
      if (current) keptIds.add(`${current.type}\0${current.id}`);
      skipped++;
    } else if (current && Date.parse(record.updatedAt) === Date.parse(current.updatedAt)) {
      if (!sameRecordContent(record, current)) conflicts.push(record);
      keptIds.add(`${current.type}\0${current.id}`);
    } else {
      importRecords.push(record);
    }
  }
  return { importRecords, conflicts, keptLocal: local.filter((record) => keptIds.has(`${record.type}\0${record.id}`)), skipped };
}

export class RecoveryService {
  constructor(private readonly adapter: RecoveryDataAdapter) {}

  async backup(root: string, archiveId: string, scopes: RecoveryScope[], options: {
    expectedDigest?: string | null;
    verifyBinding?: () => Promise<boolean>;
    attachments?: unknown;
    pendingConflicts?: unknown;
  } = {}): Promise<RecoveryManifest> {
    const selected = validateScopes(scopes);
    const records = await this.adapter.listRecords(selected);
    const manifest = createManifest({ archiveId, coverage: selected, records });
    if (options.attachments !== undefined) manifest.attachments = options.attachments;
    if (options.pendingConflicts !== undefined) manifest.pendingConflicts = options.pendingConflicts;
    await writeManifest(root, manifest, options);
    return manifest;
  }

  async restore(root: string, mode: RecoveryMode, scopes: RecoveryScope[], confirmed: boolean, expectedDigest?: string,
    options: { archiveBindingId?: string } = {}): Promise<RecoverySummary> {
    const selected = validateScopes(scopes);
    if (mode === 'overwrite' && !confirmed) throw new RecoveryError('覆盖恢复必须先明确确认', 'confirmation-required');
    const snapshot = await readManifestSnapshot(root);
    if (expectedDigest && snapshot.digest !== expectedDigest) throw new RecoveryError('恢复清单已变化，请重新预览并确认');
    const manifest = snapshot.manifest;
    const covered = new Set(manifest.coverage);
    const allowed = selected.filter((scope) => covered.has(scope));
    if (allowed.length === 0) throw new RecoveryError('恢复清单不包含所选范围');
    const incoming = manifest.records;
    const local = await this.adapter.listRecords(allowed);
    const scopedIncoming = incoming.filter((r) => scopeForType(r.type) && allowed.includes(scopeForType(r.type)!));
    const isTaskEvidence = (item: RecoveryRecord) => item.type === 'task:pending-checkpoint' || item.type === 'task:github-upgrade';
    const mergeable = scopedIncoming.filter((item) => !isTaskEvidence(item));
    const plan = mode === 'overwrite' ? planOverwrite(local, mergeable) : planIncremental(local, mergeable);
    const evidenceRecords = scopedIncoming.filter(isTaskEvidence);
    const applied = await this.adapter.applyRecords({ mode, scopes: allowed, records: [...plan.importRecords, ...evidenceRecords], expectedLocal: local,
      confirmed, archiveBindingConfirmed: confirmed, archiveBindingId: options.archiveBindingId, sourceManifestDigest: snapshot.digest,
      sourceArchiveId: manifest.archiveId.trim() && manifest.archiveId.length <= 150 ? manifest.archiveId : undefined,
      ...(manifest.pendingConflicts === undefined ? {} : { pendingConflicts: manifest.pendingConflicts }) });
    return { ...applied, keptLocal: applied.keptLocal + plan.keptLocal.length, conflicts: [...plan.conflicts, ...applied.conflicts], skipped: applied.skipped + plan.skipped };
  }
}

function scopeForType(type: string): RecoveryScope | null {
  if (type === 'agent:instruction-draft') return 'agent-instructions';
  const prefix = type.split(':', 1)[0];
  const map: Record<string, RecoveryScope> = { project: 'projects', task: 'tasks', preference: 'preferences', agent: 'agents', archive: 'archive-references' };
  return map[prefix] ?? null;
}
