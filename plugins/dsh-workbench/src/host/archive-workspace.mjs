import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { normalizeRelPath, LISTED_ONLY_TOP_DIRS, BLOCKED_TOP_DIRS } from '../../../../src/main/archive/guard.ts';
import { openTrustedFile } from '../../../../src/main/archive/resource-access.ts';
import { ACTIVE_PROJECT_NAME, BOUND_ARCHIVE_CARD_DESCRIPTION, DEFAULT_ARCHIVE_CARD_ID, LEGACY_ACTIVE_PROJECT_NAMES } from '../shared/default-organization.mjs';
import { archiveDocumentLines, validArchiveLineRange } from '../shared/archive-passage.mjs';
import { execAtomicSchema } from './sqlite-schema-batch.mjs';
import { archiveStarterTemplates } from './archive-starter-templates.mjs';
import { resolveProjectArchiveRoles } from './archive-intake-roles.mjs';
import { buildPersonalArchiveFiles, normalizePersonalArchiveInput } from '../shared/personal-archive.mjs';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif']);
const IMAGE_MIME_TYPES = Object.freeze({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif' });
const TEXT_EXTENSIONS = new Set(['.txt', '.text', '.csv', '.tsv', '.log', '.ini', '.toml', '.yaml', '.yml']);
const MAX_ARCHIVE_SEARCH_SCAN = 10000;
const MAX_ARCHIVE_SEARCH_RESULTS = 500;
const MAX_ARCHIVE_TEXT_BYTES = 256 * 1024;
const MAX_ARCHIVE_CONTENT_SEARCH_FILES = 300;
const MAX_ARCHIVE_CONTENT_SEARCH_BYTES = 4 * 1024 * 1024;
const MAX_ARCHIVE_CONTENT_SEARCH_RESULTS = 200;
const ARCHIVE_SEARCH_TEXT_EXTENSIONS = new Set(['.md', ...TEXT_EXTENSIONS]);
const MAX_ARCHIVE_IMAGE_BYTES = 8 * 1024 * 1024;
const archiveDocumentDigest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const ARCHIVE_SECTIONS = Object.freeze([
  { id: 'entry', label: '入口', relativePath: '00-入口' },
  { id: 'personal', label: '个人档案', relativePath: '01-个人档案' },
  { id: 'projects', label: '项目档案', relativePath: '02-项目档案' },
  { id: 'rules', label: '规则与方法', relativePath: '03-通用方法' },
]);
const ARCHIVE_OVERVIEW_SECTIONS = Object.freeze([
  ...ARCHIVE_SECTIONS,
  { id: 'personal-rules', label: '通用规则', relativePath: '03-通用规则' },
  { id: 'projects-v2', label: '项目档案（新版）', relativePath: '04-项目档案' },
  { id: 'tasks', label: '任务档案', relativePath: '02-任务档案' },
]);
const DEFAULT_SUBDIRS = [
  '00-入口', '02-项目档案', '03-通用方法', '04-推广', '90-历史归档',
  '02-项目档案/示例项目',
  '02-项目档案/示例项目/02-计划与当前状态',
  '02-项目档案/示例项目/03-决策台账',
  '02-项目档案/示例项目/08-执行记录',
];
let directoryPickerActive = false;
const WINDOWS_DOCUMENTS_SCRIPT = "$OutputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; [Console]::Write([Environment]::GetFolderPath([Environment+SpecialFolder]::MyDocuments))";
const WINDOWS_DOCUMENTS_COMMAND = Buffer.from(WINDOWS_DOCUMENTS_SCRIPT, 'utf16le').toString('base64');
let knownDocumentsDirPromise;

export function nonWindowsDocumentsDir(userProfile, home = homedir()) {
  return path.join(userProfile || home, 'Documents');
}

export async function resolveLinuxDocumentsDir(home = homedir(), env = process.env) {
  const linuxPath = path.posix;
  const configHome = env.XDG_CONFIG_HOME && linuxPath.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : linuxPath.join(home, '.config');
  let contents;
  try {
    contents = await fs.readFile(linuxPath.join(configHome, 'user-dirs.dirs'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return linuxPath.join(home, 'Documents');
    throw new Error('archive-documents-folder-unavailable');
  }

  const entries = contents.split(/\r?\n/).filter((line) => /^\s*XDG_DOCUMENTS_DIR\s*=/.test(line));
  if (!entries.length) return linuxPath.join(home, 'Documents');
  if (entries.length !== 1) throw new Error('archive-documents-folder-unavailable');
  const match = entries[0].match(/^\s*XDG_DOCUMENTS_DIR\s*=\s*("(?:\\.|[^"\\])*")\s*(?:#.*)?$/);
  if (!match) throw new Error('archive-documents-folder-unavailable');

  const quoted = match[1].slice(1, -1);
  let value = '';
  for (let index = 0; index < quoted.length; index += 1) {
    const character = quoted[index];
    if (character === '\\' && index + 1 < quoted.length && /[\\"$`]/.test(quoted[index + 1])) {
      value += quoted[++index];
    } else if (character === '$' && index === 0 && quoted.startsWith('$HOME') && (quoted.length === 5 || quoted[5] === '/')) {
      value += home;
      index += 4;
    } else if (character === '\x00' || character === '`' || character === '$') {
      throw new Error('archive-documents-folder-unavailable');
    } else value += character;
  }
  if (!linuxPath.isAbsolute(value)) throw new Error('archive-documents-folder-unavailable');
  return linuxPath.normalize(value);
}

function resolveDocumentsDir(provided) {
  if (provided) return Promise.resolve(provided);
  if (!knownDocumentsDirPromise) {
    const lookup = process.platform === 'win32'
      ? new Promise((resolve, reject) => execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_DOCUMENTS_COMMAND], { windowsHide: true, timeout: 10000, maxBuffer: 4096 }, (error, stdout) => error ? reject(new Error('archive-documents-folder-unavailable')) : resolve(stdout.trim() || path.join(process.env.USERPROFILE ?? '', 'Documents'))))
      : process.platform === 'linux'
        ? resolveLinuxDocumentsDir()
        : Promise.resolve(nonWindowsDocumentsDir(process.env.USERPROFILE, homedir()));
    knownDocumentsDirPromise = lookup.catch(error => {
      knownDocumentsDirPromise = undefined;
      throw error;
    });
  }
  return knownDocumentsDirPromise;
}

function checkedLocation(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('archive-location-must-be-absolute');
  const resolved = path.resolve(root);
  if (/^(?:\\\\|\\\?\\|\\\.\\)/.test(root) || (process.platform === 'win32' && /^\\(?!\\)/.test(root)) || path.parse(resolved).root.toLowerCase() === resolved.toLowerCase() || /^[a-z]:[^\\/]/i.test(root)) throw new Error('archive-location-form-not-allowed');
  if (resolved.split(path.sep).some((segment, index) => (index > 0 || !/^[a-z]:$/i.test(segment)) && (segment.startsWith('.') || /[<>:"|?*\x00-\x1f]/.test(segment) || /[. ]$/.test(segment) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)))) throw new Error('archive-location-form-not-allowed');
  return resolved;
}

function allowedRel(rel) {
  const normalized = normalizeRelPath(rel);
  if (normalized.split('/').some((segment) => segment.startsWith('.'))) throw new Error('archive-hidden-path-blocked');
  if (normalized.split('/').some((segment) => /[<>:"|?*\x00-\x1f]/.test(segment) || /[. ]$/.test(segment) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))) throw new Error('archive-path-form-not-allowed');
  const top = normalized.split('/')[0];
  if (BLOCKED_TOP_DIRS.has(top)) throw new Error('archive-path-blocked');
  return normalized;
}

async function assertNoLinkComponents(root, rel = '') {
  let cursor = root;
  const stat = await fs.lstat(cursor, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('archive-root-not-directory');
  for (const part of rel ? rel.split('/') : []) {
    cursor = path.join(cursor, part);
    const next = await fs.lstat(cursor, { bigint: true });
    if (next.isSymbolicLink()) throw new Error('archive-reparse-point-blocked');
  }
}

async function statSafeDirectory(root, rel) {
  await assertNoLinkComponents(root, rel);
  const absolute = rel ? path.join(root, ...rel.split('/')) : root;
  const stat = await fs.lstat(absolute, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('archive-reparse-point-blocked');
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

async function assertDirectoryStable(root, rel, before) {
  const after = await statSafeDirectory(root, rel);
  if (before.dev !== after.dev || before.ino !== after.ino) throw new Error('archive-directory-changed-during-list');
}

async function assertTrustedRegularFile(root, rel) {
  const opened = await openTrustedFile(root, rel);
  try {
    if (opened.identity.nlink !== 1n) throw new Error('archive-hardlink-blocked');
  } finally { await opened.handle.close(); }
}

async function createChildDirectory(parent, name) {
  const target = path.join(parent, name);
  try {
    const stat = await fs.lstat(target, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('archive-reparse-point-blocked');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.mkdir(target);
  }
  return target;
}

async function initializeDefaultArchive(docs, root) {
  const relativeToDocuments = (target) => path.relative(docs, target).split(path.sep).join('/');
  await assertNoLinkComponents(docs);
  await createChildDirectory(docs, ACTIVE_PROJECT_NAME);
  await assertNoLinkComponents(docs, relativeToDocuments(path.dirname(root)));

  // Claim the whole archive exclusively before writing any starter content.
  await fs.mkdir(root);
  const created = new Map();
  try {
    created.set(root, await fs.lstat(root, { bigint: true }));
    for (const relative of DEFAULT_SUBDIRS) {
      const directory = path.join(root, relative);
      await assertNoLinkComponents(docs, relativeToDocuments(path.dirname(directory)));
      await fs.mkdir(directory);
      created.set(directory, await fs.lstat(directory, { bigint: true }));
    }
    for (const [relative, contents] of Object.entries(archiveStarterTemplates)) {
      const file = path.join(root, relative);
      await assertNoLinkComponents(docs, relativeToDocuments(path.dirname(file)));
      const handle = await fs.open(file, 'wx', 0o600);
      try { await handle.writeFile(contents, 'utf8'); }
      finally {
        try { created.set(file, await handle.stat({ bigint: true })); }
        finally { await handle.close(); }
      }
    }
  } catch (error) {
    // Roll back our own files and empty directories, leaving unrelated entries alone.
    for (const [target, original] of [...created].reverse()) {
      try {
        await assertNoLinkComponents(docs, relativeToDocuments(path.dirname(target)));
        const current = await fs.lstat(target, { bigint: true });
        if (current.dev !== original.dev || current.ino !== original.ino || current.isSymbolicLink()) continue;
        if (original.isDirectory()) await fs.rmdir(target);
        else if (current.size === original.size && current.mtimeNs === original.mtimeNs) await fs.unlink(target);
      } catch { /* Leave entries that could not be safely removed. */ }
    }
    throw new Error('archive-template-initialization-failed', { cause: error });
  }
}

function rootsOverlap(first, second) {
  const contains = (parent, child) => {
    const relative = path.relative(path.resolve(parent), path.resolve(child));
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  return contains(first, second) || contains(second, first);
}

export async function physicalPath(target) {
  let cursor = path.resolve(target);
  const suffix = [];
  while (true) {
    try {
      const real = await fs.realpath(cursor);
      return path.join(real, ...suffix.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function restrictedArchivePath(relativePath) {
  return LISTED_ONLY_TOP_DIRS.has(relativePath.split('/')[0]);
}

export function isArchivePermissionDenied(error) {
  return [error?.code, error?.cause?.code].some(code => code === 'EACCES' || code === 'EPERM');
}

function entryFromInfo(name, relativePath, info) {
  if (info.isSymbolicLink() || info.nlink !== 1n && info.isFile()) return null;
  const restricted = restrictedArchivePath(relativePath);
  if (info.isDirectory()) return { name, relativePath, type: 'directory', readAllowed: false, linkAllowed: false, restricted };
  if (!info.isFile()) return null;
  const extension = path.extname(name).toLowerCase();
  const type = extension === '.md' ? 'markdown' : IMAGE_EXTENSIONS.has(extension) ? 'image' : TEXT_EXTENSIONS.has(extension) ? 'text' : 'file';
  const size = Number(info.size);
  const withinPreviewLimit = type === 'markdown' ? size <= 512 * 1024 : type === 'image' ? size <= MAX_ARCHIVE_IMAGE_BYTES : type === 'text';
  return {
    name, relativePath, type,
    readAllowed: !restricted && withinPreviewLimit,
    linkAllowed: !restricted && (type === 'markdown' || type === 'image'),
    restricted,
    extension: extension || null,
    size,
  };
}

function decodeArchiveText(buffer, truncated) {
  let encoding = 'utf-8';
  let start = 0;
  let end = buffer.length;
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) { encoding = 'utf-16le'; start = 2; }
  else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) { encoding = 'utf-16be'; start = 2; }
  if (truncated && encoding.startsWith('utf-16') && (end - start) % 2) end--;
  let text;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(buffer.subarray(start, end), { stream: truncated }); }
  catch { throw new Error('archive-text-not-valid-encoding'); }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw new Error('archive-text-not-plain-text');
  return text;
}

export function createArchiveWorkspace({ store, stateDir, documentsDir = null, servedRoot = null, discoveryRoots = [], scopedReader = null, directoryPicker = null }) {
  let directoryPickerService = null;
  let activePickerController = null;
  const injectedPicker = typeof directoryPicker === 'function' ? directoryPicker : null;
  const directoryPickerAvailable = () => Boolean(injectedPicker || directoryPickerService);
  const setDirectoryPicker = (service) => {
    activePickerController?.abort();
    activePickerController = null;
    directoryPickerService = null;
    try {
      const capability = service?.capability?.();
      if (capability?.kind === 'native' && typeof capability.pick === 'function') {
        directoryPickerService = capability;
      }
    } catch {}
  };
  if (!store?.db || !path.isAbsolute(stateDir)) throw new Error('archive-workspace-dependencies-invalid');
  const db = store.db;
  const assertSafeRoot = async (root) => {
    if (rootsOverlap(root, stateDir) || (servedRoot && rootsOverlap(root, servedRoot))) throw new Error('archive-location-overlaps-workbench-state-or-served-root');
    const physicalArchive = await physicalPath(root);
    const physicalState = await physicalPath(stateDir);
    const physicalServed = servedRoot ? await physicalPath(servedRoot) : null;
    if (rootsOverlap(physicalArchive, physicalState) || (physicalServed && rootsOverlap(physicalArchive, physicalServed))) throw new Error('archive-location-overlaps-workbench-state-or-served-root');
  };
  execAtomicSchema(db, `CREATE TABLE IF NOT EXISTS archive_workspace_location (id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, root_dev TEXT NOT NULL DEFAULT '', root_ino TEXT NOT NULL DEFAULT '', binding_id TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS archive_workspace_card_links (card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE, rel_path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, rel_path));
    CREATE TABLE IF NOT EXISTS archive_workspace_card_passages (
      id TEXT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES workbench_cards(id) ON DELETE CASCADE,
      binding_id TEXT NOT NULL, rel_path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
      content_sha256 TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(card_id,binding_id,rel_path,start_line,end_line,content_sha256)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS archive_workspace_sync_keys (stable_key TEXT PRIMARY KEY, card_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS archive_workspace_card_sources (card_id TEXT NOT NULL, relative_path TEXT NOT NULL, label TEXT NOT NULL, binding_id TEXT NOT NULL, stable_key TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(card_id, relative_path, binding_id));
    CREATE TRIGGER IF NOT EXISTS archive_workspace_clear_deleted_card_links AFTER UPDATE OF deleted_at ON workbench_cards WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN DELETE FROM archive_workspace_card_links WHERE card_id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS archive_workspace_clear_deleted_card_passages AFTER UPDATE OF deleted_at ON workbench_cards WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN DELETE FROM archive_workspace_card_passages WHERE card_id=NEW.id; END;`);
  const legacyProjectSourcePaths = LEGACY_ACTIVE_PROJECT_NAMES.map((name) => `02-项目档案/${name}`);
  const legacySourcePathPlaceholders = legacyProjectSourcePaths.map(() => '?').join(',');
  const legacySourceLabelPlaceholders = LEGACY_ACTIVE_PROJECT_NAMES.map(() => '?').join(',');
  db.prepare(`UPDATE archive_workspace_card_sources SET label=?
    WHERE card_id IN (SELECT id FROM workbench_cards WHERE project_name=?)
      AND relative_path IN (${legacySourcePathPlaceholders}) AND label IN (${legacySourceLabelPlaceholders})`)
    .run(ACTIVE_PROJECT_NAME, ACTIVE_PROJECT_NAME, ...legacyProjectSourcePaths, ...LEGACY_ACTIVE_PROJECT_NAMES);
  const locationColumns = new Set(db.prepare('PRAGMA table_info(archive_workspace_location)').all().map((column) => column.name));
  if (!locationColumns.has('root_dev')) db.exec("ALTER TABLE archive_workspace_location ADD COLUMN root_dev TEXT NOT NULL DEFAULT ''");
  if (!locationColumns.has('root_ino')) db.exec("ALTER TABLE archive_workspace_location ADD COLUMN root_ino TEXT NOT NULL DEFAULT ''");
  if (!locationColumns.has('binding_id')) db.exec("ALTER TABLE archive_workspace_location ADD COLUMN binding_id TEXT NOT NULL DEFAULT ''");

  let mutationQueue = Promise.resolve();
  let assertBindingChangeAllowed = () => {};
  const serializeMutation = (operation) => {
    const result = mutationQueue.then(operation, operation);
    mutationQueue = result.catch(() => {});
    return result;
  };

  const getRoot = () => db.prepare('SELECT root FROM archive_workspace_location WHERE id=1').get()?.root ?? null;
  const readLocation = db.prepare('SELECT root,root_dev,root_ino,binding_id FROM archive_workspace_location WHERE id=1');
  const requireRoot = async (row = readLocation.get()) => {
    const root = row?.root;
    if (!root) throw new Error('archive-workspace-not-bound');
    if (!row.root_dev || !row.root_ino || !row.binding_id) throw new Error('archive-root-pin-missing');
    const checked = checkedLocation(root);
    let stat;
    try {
      await assertSafeRoot(checked);
      stat = await fs.lstat(checked, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw new Error('archive-root-location-missing', { cause: error });
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || (row.root_dev && String(stat.dev) !== row.root_dev) || (row.root_ino && String(stat.ino) !== row.root_ino)) throw new Error('archive-root-identity-changed');
    return { root: checked, bindingId: row.binding_id || null, identity: { dev: String(stat.dev), ino: String(stat.ino) } };
  };
  const setRoot = async (root, { beforeBind, requireUnbound = false } = {}) => {
    await assertSafeRoot(root);
    const stat = await fs.lstat(root, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('archive-location-not-directory');
    const current = db.prepare('SELECT root,root_dev,root_ino,binding_id FROM archive_workspace_location WHERE id=1').get();
    if (requireUnbound && current) throw new Error('archive-personal-existing-binding');
    const unchanged = current && path.resolve(current.root) === root && String(stat.dev) === current.root_dev && String(stat.ino) === current.root_ino;
    if (current?.binding_id && !unchanged) assertBindingChangeAllowed(current.binding_id);
    const bindingId = unchanged && current.binding_id ? current.binding_id : randomUUID();
    if (beforeBind) await beforeBind(bindingId);
    const conflict = requireUnbound ? 'DO NOTHING'
      : 'DO UPDATE SET root=excluded.root,root_dev=excluded.root_dev,root_ino=excluded.root_ino,binding_id=excluded.binding_id';
    const { changes } = db.prepare(`INSERT INTO archive_workspace_location(id,root,root_dev,root_ino,binding_id) VALUES(1,?,?,?,?) ON CONFLICT(id) ${conflict}`)
      .run(root, String(stat.dev), String(stat.ino), bindingId);
    if (requireUnbound && changes !== 1) throw new Error('archive-personal-existing-binding');
    return bindingId;
  };
  const requireCard = (cardId) => {
    if (typeof cardId !== 'string' || !cardId || !db.prepare('SELECT 1 FROM workbench_cards WHERE id=? AND deleted_at IS NULL').get(cardId)) throw new Error('archive-card-not-found');
  };
  const ARCHIVE_AGENT_ID = 'dsh-workbench-default-org-v1-archive';
  const PROJECT_MANAGER_ID = 'dsh-workbench-default-org-v1-project-manager';
  const DEFAULT_WORKBENCH_CARD_ID = 'dsh-workbench-default-card-v1-workbench';
  const listEntries = async (root, relativePath = '', { requireDirectory = false } = {}) => {
    const rel = relativePath ? allowedRel(relativePath) : '';
    const dir = rel ? path.join(root, ...rel.split('/')) : root;
    let names;
    try {
      const before = await statSafeDirectory(root, rel);
      names = await fs.readdir(dir, { withFileTypes: true });
      await assertDirectoryStable(root, rel, before);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (requireDirectory) throw new Error('archive-folder-unavailable');
      return [];
    }
    const out = [];
    for (const item of names) {
      if (item.name.startsWith('.')) continue;
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      let safe;
      try { safe = allowedRel(childRel); } catch { continue; }
      const absolute = path.join(root, ...safe.split('/'));
      let info;
      try { info = await fs.lstat(absolute, { bigint: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const entry = entryFromInfo(item.name, safe, info);
      if (entry) out.push(entry);
    }
    return out.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  };
  const verifyOpenedEntry = async (opened, before, after, bytesRead) => {
    const current = await requireRoot();
    if (opened.identity.nlink !== 1n || after.nlink !== 1n || Number(after.size) !== opened.size || Number(after.mtimeMs) !== opened.mtimeMs
      || String(after.dev) !== String(opened.identity.dev) || String(after.ino) !== String(opened.identity.ino)
      || current.identity.dev !== before.identity.dev || current.identity.ino !== before.identity.ino || current.bindingId !== before.bindingId
      || bytesRead > opened.size) throw new Error('archive-preview-changed-during-read');
  };

  const saveLinkInMutation = async (cardId, relativePath, expectedBindingId) => {
    const rel = allowedRel(relativePath);
    if (LISTED_ONLY_TOP_DIRS.has(rel.split('/')[0])) throw new Error('archive-link-to-listed-only-denied');
    if (!/\.md$/i.test(rel) && !IMAGE_EXTENSIONS.has(path.extname(rel).toLowerCase())) throw new Error('archive-link-type-not-allowed');
    const { root, bindingId } = await requireRoot();
    if (expectedBindingId !== null && expectedBindingId !== bindingId) throw new Error('archive-reference-binding-changed');
    await assertTrustedRegularFile(root, rel);
    if ((await requireRoot()).bindingId !== bindingId) throw new Error('archive-binding-changed-during-link');
    requireCard(cardId);
    db.prepare('INSERT OR IGNORE INTO archive_workspace_card_links(card_id,rel_path,created_at) VALUES(?,?,?)').run(cardId, rel, new Date().toISOString());
  };

  return {
    withArchiveMutation: serializeMutation,
    saveRestoredCardArchiveLinkInMutation: saveLinkInMutation,
    setBindingChangeGuard(guard) { assertBindingChangeAllowed = guard; },
    async getArchiveLocation() {
      const row = readLocation.get();
      let identityValid = !row;
      let accessDenied = false;
      let unavailableReason;
      if (row) {
        try {
          await requireRoot(row);
          identityValid = true;
        } catch (error) {
          accessDenied = isArchivePermissionDenied(error);
          if (error?.message === 'archive-root-location-missing') unavailableReason = 'missing';
          else if (error?.message === 'archive-root-identity-changed') unavailableReason = 'identity-changed';
        }
      }
      let defaultLocation = null;
      try { defaultLocation = path.join(await resolveDocumentsDir(documentsDir), ACTIVE_PROJECT_NAME, '协作档案'); }
      catch (error) { if (error.message !== 'archive-documents-folder-unavailable') throw error; }
      return { root: row?.root ?? null, bindingId: row?.binding_id || null, identityValid, ...(accessDenied ? { accessDenied } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
        linkedPathCount: db.prepare('SELECT COUNT(*) AS count FROM archive_workspace_card_links').get().count, defaultLocation, directoryPickerAvailable: directoryPickerAvailable() };
    },
    async getArchiveOverview() {
      const boundRoot = getRoot();
      if (boundRoot) {
        const before = await requireRoot();
        const sections = [];
        const unavailableSections = [];
        for (const definition of ARCHIVE_OVERVIEW_SECTIONS) {
          const absolute = path.join(before.root, definition.relativePath);
          try {
            const stat = await fs.lstat(absolute, { bigint: true });
            if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
            const items = await listEntries(before.root, definition.relativePath);
            sections.push({ ...definition, items });
          } catch (error) {
            if (isArchivePermissionDenied(error)) unavailableSections.push(definition.label);
            else if (error.code !== 'ENOENT') throw error;
          }
        }
        const after = await requireRoot();
        if (before.bindingId !== after.bindingId || before.identity.dev !== after.identity.dev || before.identity.ino !== after.identity.ino) throw new Error('archive-binding-changed-during-overview');
        return { suggestedLocation: null, sections, ...(unavailableSections.length ? { unavailableSections } : {}), directoryPickerAvailable: directoryPickerAvailable() };
      }

      let docs = null;
      try { docs = await resolveDocumentsDir(documentsDir); }
      catch (error) { if (error.message !== 'archive-documents-folder-unavailable') throw error; }
      const candidates = [
        ...discoveryRoots.filter((candidate) => typeof candidate === 'string' && path.isAbsolute(candidate)).slice(0, 4),
        ...(docs ? [path.join(docs, 'AI协作档案'), path.join(docs, ACTIVE_PROJECT_NAME, '协作档案'), ...LEGACY_ACTIVE_PROJECT_NAMES.map((name) => path.join(docs, name, '协作档案'))] : []),
      ];
      const seen = new Set();
      for (const candidate of candidates) {
        let root;
        try { root = checkedLocation(candidate); } catch { continue; }
        const key = process.platform === 'win32' ? root.toLowerCase() : root;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          await assertSafeRoot(root);
          const stat = await fs.lstat(root, { bigint: true });
          if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
          await assertNoLinkComponents(root);
          let recognized = 0;
          for (const section of ARCHIVE_OVERVIEW_SECTIONS) {
            try {
              const child = await fs.lstat(path.join(root, section.relativePath), { bigint: true });
              if (child.isDirectory() && !child.isSymbolicLink()) recognized++;
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          let hasEntryDocument = false;
          try {
            const entryFile = await fs.lstat(path.join(root, '00-入口', '00-开始这里.md'), { bigint: true });
            hasEntryDocument = entryFile.isFile() && !entryFile.isSymbolicLink() && entryFile.nlink === 1n && entryFile.size > 0n;
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (recognized >= 2 && hasEntryDocument) return { suggestedLocation: root, sections: [], directoryPickerAvailable: directoryPickerAvailable() };
        } catch (error) { if (!['ENOENT', 'archive-location-overlaps-workbench-state-or-served-root'].includes(error.code ?? error.message)) throw error; }
      }
      return { suggestedLocation: null, sections: [], directoryPickerAvailable: directoryPickerAvailable() };
    },
    setDirectoryPicker,
    async chooseArchiveDirectory() {
      if (directoryPickerActive) throw new Error('archive-folder-picker-already-open');
      if (!injectedPicker && !directoryPickerService) throw new Error('archive-folder-picker-unavailable');
      directoryPickerActive = true;
      const controller = new AbortController();
      activePickerController = controller;
      const pickerCapability = directoryPickerService;
      const picker = injectedPicker ?? ((signal) => pickerCapability.pick(signal));
      try {
        let onAbort;
        try {
          const pending = Promise.resolve().then(() => {
            if (controller.signal.aborted) throw new Error('archive-folder-picker-unavailable');
            return picker(controller.signal);
          });
          const cancelled = new Promise((_, reject) => {
            onAbort = () => reject(new Error('archive-folder-picker-unavailable'));
            controller.signal.addEventListener('abort', onAbort, { once: true });
          });
          const selected = await Promise.race([pending, cancelled]);
          const ensureActive = () => { if (controller.signal.aborted) throw new Error('archive-folder-picker-unavailable'); };
          ensureActive();
          if (!selected) return null;
          const root = checkedLocation(selected);
          await assertSafeRoot(root);
          ensureActive();
          const stat = await fs.lstat(root, { bigint: true });
          ensureActive();
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('archive-location-not-directory');
          await assertNoLinkComponents(root);
          ensureActive();
          return root;
        } finally {
          if (onAbort) controller.signal.removeEventListener('abort', onAbort);
        }
      } finally {
        if (activePickerController === controller) activePickerController = null;
        directoryPickerActive = false;
      }
    },
    async createArchiveLocation() { return serializeMutation(async () => {
      const docs = checkedLocation(await resolveDocumentsDir(documentsDir));
      const root = path.join(docs, ACTIVE_PROJECT_NAME, '协作档案');
      await assertSafeRoot(root);
      const previous = getRoot();
      if (previous && path.resolve(previous) !== path.resolve(root)) throw new Error('archive-rebind-requires-explicit-location-selection');
      if (previous) await requireRoot();
      let existing = null;
      try { existing = await fs.lstat(root, { bigint: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error('archive-location-not-directory');
      if (!existing) await initializeDefaultArchive(docs, root);
      await assertNoLinkComponents(docs, path.relative(docs, root).split(path.sep).join('/'));
      const bindingId = await setRoot(root);
      return { root, created: !existing, bindingId };
    }); },
    async createPersonalArchive(input, { beforeBind } = {}) { return serializeMutation(async () => {
      const values = normalizePersonalArchiveInput(input, { allowPartial: true });
      if (!values) throw new Error('archive-personal-input-invalid');
      if (readLocation.get()) throw new Error('archive-personal-existing-binding');
      const docs = checkedLocation(await resolveDocumentsDir(documentsDir));
      await assertSafeRoot(docs);
      await assertNoLinkComponents(docs);
      const root = checkedLocation(path.join(docs, 'AI协作档案'));
      await assertSafeRoot(root);
      const files = buildPersonalArchiveFiles(values);
      const created = new Map();
      let bound = false;
      try { await fs.mkdir(root); }
      catch (error) { if (error.code === 'EEXIST') throw new Error('archive-personal-destination-exists', { cause: error }); throw error; }
      try {
        created.set(root, await fs.lstat(root, { bigint: true }));
        const directories = new Set(Object.keys(files).flatMap((relative) => {
          const parts = relative.split('/');
          return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
        }));
        for (const relative of [...directories].sort()) {
          const directory = path.join(root, ...relative.split('/'));
          await assertNoLinkComponents(docs, path.relative(docs, path.dirname(directory)).split(path.sep).join('/'));
          await fs.mkdir(directory);
          created.set(directory, await fs.lstat(directory, { bigint: true }));
        }
        for (const [relative, contents] of Object.entries(files)) {
          const file = path.join(root, ...relative.split('/'));
          await assertNoLinkComponents(docs, path.relative(docs, path.dirname(file)).split(path.sep).join('/'));
          const handle = await fs.open(file, 'wx', 0o600);
          try { await handle.writeFile(contents, 'utf8'); }
          finally {
            try { created.set(file, await handle.stat({ bigint: true })); }
            finally { await handle.close(); }
          }
        }
        await setRoot(root, { beforeBind, requireUnbound: true });
        bound = true;
        const identity = await requireRoot();
        return { root: identity.root, created: true, bindingId: identity.bindingId };
      } catch (error) {
        for (const [target, original] of (bound ? [] : [...created].reverse())) {
          try {
            await assertNoLinkComponents(docs, path.relative(docs, path.dirname(target)).split(path.sep).join('/'));
            const current = await fs.lstat(target, { bigint: true });
            if (current.dev !== original.dev || current.ino !== original.ino || current.isSymbolicLink()) continue;
            if (original.isDirectory()) await fs.rmdir(target);
            else if (current.size === original.size && current.mtimeNs === original.mtimeNs) await fs.unlink(target);
          } catch { /* Preserve anything that no longer matches our exclusive creation. */ }
        }
        throw error;
      }
    }); },
    async bindArchiveLocation(input, { movedArchive = false, switchArchive = false } = {}) { return serializeMutation(async () => {
      const root = checkedLocation(input);
      await assertSafeRoot(root);
      const stat = await fs.lstat(root, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('archive-location-not-directory');
      await assertNoLinkComponents(root);
      const previousRow = db.prepare('SELECT root,root_dev,root_ino FROM archive_workspace_location WHERE id=1').get();
      const previous = previousRow?.root ?? null;
      const needsMove = previous && (path.resolve(previous) !== root || previousRow.root_dev !== String(stat.dev) || previousRow.root_ino !== String(stat.ino));
      if (needsMove) {
        const references = db.prepare('SELECT DISTINCT rel_path FROM archive_workspace_card_links').all();
        if (references.length ? !movedArchive : !switchArchive) throw new Error(references.length ? 'archive-rebind-requires-moved-archive-intent' : 'archive-switch-requires-explicit-confirmation');
        const missing = [];
        for (const { rel_path: rel } of references) {
          try {
            await assertTrustedRegularFile(root, rel);
          } catch { missing.push(rel); }
        }
        if (missing.length) throw Object.assign(new Error('archive-move-missing-linked-paths'), { missing });
      }
      return { root, bindingId: await setRoot(root) };
    }); },
    async listArchiveEntries(relativePath = '', expectedBindingId = null) {
      const before = await requireRoot();
      if (expectedBindingId !== null && before.bindingId !== expectedBindingId) throw new Error('archive-binding-changed-before-read');
      const out = await listEntries(before.root, relativePath, { requireDirectory: true });
      const current = await requireRoot();
      if (current.bindingId !== before.bindingId || current.identity.dev !== before.identity.dev || current.identity.ino !== before.identity.ino) throw new Error('archive-root-identity-changed');
      return out;
    },
    async checkArchiveStructure(expectedBindingId) {
      if (typeof expectedBindingId !== 'string' || !expectedBindingId || expectedBindingId.length > 120) throw new Error('archive-binding-invalid');
      const before = await requireRoot();
      if (before.bindingId !== expectedBindingId) throw new Error('archive-binding-changed-before-read');
      const issues = [];
      let incomplete = false;
      const addIssue = (relativePath, message) => {
        if (issues.length >= 100) { incomplete = true; return; }
        issues.push({ path: relativePath, message });
      };
      const rootEntries = await this.listArchiveEntries('', expectedBindingId);
      const rootDirs = new Set(rootEntries.filter((entry) => entry.type === 'directory').map((entry) => entry.name));
      if (rootDirs.has('00-入口')) {
        const entries = await this.listArchiveEntries('00-入口', expectedBindingId);
        const names = new Set(entries.filter((entry) => entry.type === 'markdown').map((entry) => entry.name.toLowerCase()));
        if (!['00-开始这里.md', 'readme.md', '00-协作档案入口.md'].some((name) => names.has(name))) {
          addIssue('00-入口/00-开始这里.md', '缺少可识别的档案入口文件。');
        }
      } else if (!rootEntries.some((entry) => entry.type === 'markdown' && entry.name.toLowerCase() === 'readme.md')) {
        addIssue('00-入口/00-开始这里.md', '缺少可识别的档案入口文件。');
      }

      const layouts = [
        { name: '02-项目档案', kind: 'legacy' },
        { name: '04-项目档案', kind: 'personal' },
      ].filter(({ name }) => rootDirs.has(name));
      if (!layouts.length) addIssue('02-项目档案', '未找到旧版或新版项目档案目录。');
      const maxProjects = 50;
      let checkedProjects = 0;
      for (const layout of layouts) {
        const folders = (await this.listArchiveEntries(layout.name, expectedBindingId)).filter((entry) => entry.type === 'directory');
        const projects = folders.filter((entry) => !/^(?:未来项目|项目导航|项目索引|项目目录|00-跨项目现状)$/u.test(entry.name));
        if (checkedProjects + projects.length > maxProjects) incomplete = true;
        for (const project of projects.slice(0, Math.max(0, maxProjects - checkedProjects))) {
          checkedProjects += 1;
          const entries = await this.listArchiveEntries(project.relativePath, expectedBindingId);
          const files = new Set(entries.filter((entry) => entry.type === 'markdown').map((entry) => entry.name.toLowerCase()));
          const base = project.relativePath;
          // The original personal-archive template stored a task alongside projects.
          if (layout.kind === 'personal' && project.name === '当前任务' && files.has('00-任务入口.md') && !files.has('00-项目入口.md')) continue;
          if (layout.kind === 'legacy') {
            if (!files.has('00-项目入口.md') && !files.has('readme.md')) addIssue(`${base}/00-项目入口.md`, '缺少项目入口文件。');
            const statusDir = entries.some((entry) => entry.type === 'directory' && entry.name === '02-计划与当前状态');
            let nestedStatus = false;
            if (statusDir) nestedStatus = (await this.listArchiveEntries(`${base}/02-计划与当前状态`, expectedBindingId))
              .some((entry) => entry.type === 'markdown' && entry.name === '当前状态.md');
            if (!files.has('02-项目当前状态.md') && !files.has('02-当前状态.md') && !nestedStatus) {
              addIssue(`${base}/02-计划与当前状态/当前状态.md`, '缺少当前状态文件。');
            }
            const decisionDir = entries.some((entry) => entry.type === 'directory' && entry.name === '03-决策台账');
            let nestedDecision = false;
            if (decisionDir) nestedDecision = (await this.listArchiveEntries(`${base}/03-决策台账`, expectedBindingId))
              .some((entry) => entry.type === 'markdown' && entry.name === '决策台账.md');
            if (!files.has('03-项目决定记录.md') && !files.has('03-已确认决定.md') && !nestedDecision) {
              addIssue(`${base}/03-决策台账/决策台账.md`, '缺少决定记录文件。');
            }
          } else {
            if (!files.has('00-项目入口.md')) addIssue(`${base}/00-项目入口.md`, '缺少项目入口文件。');
            if (!files.has('02-项目当前状态.md') && !files.has('02-当前状态.md')) addIssue(`${base}/02-项目当前状态.md`, '缺少当前状态文件。');
            if (!files.has('03-项目决定记录.md') && !files.has('03-已确认决定.md')) addIssue(`${base}/03-项目决定记录.md`, '缺少决定记录文件。');
          }
        }
      }
      const after = await requireRoot();
      if (after.bindingId !== before.bindingId || after.identity.dev !== before.identity.dev || after.identity.ino !== before.identity.ino) throw new Error('archive-root-identity-changed');
      return { issues, incomplete };
    },
    async searchArchiveEntries(query, options) {
      if (typeof query !== 'string' || !query.trim() || query.length > 120) throw new Error('archive-search-query-invalid');
      const before = await requireRoot();
      const needle = query.trim().toLocaleLowerCase();
      let searchContent = false;
      let scope = '';
      if (options !== undefined) {
        if (!options || typeof options !== 'object' || Array.isArray(options)
          || ![Object.prototype, null].includes(Object.getPrototypeOf(options))
          || Reflect.ownKeys(options).some((key) => typeof key !== 'string' || !['searchContent', 'relativePath'].includes(key))) {
          throw new Error('archive-search-options-invalid');
        }
        if (options.searchContent !== undefined && typeof options.searchContent !== 'boolean') throw new Error('archive-search-options-invalid');
        if (options.relativePath !== undefined && (typeof options.relativePath !== 'string' || options.relativePath.length > 1024)) throw new Error('archive-search-options-invalid');
        searchContent = options.searchContent === true;
        if (options.relativePath) {
          if (!searchContent) throw new Error('archive-search-options-invalid');
          scope = allowedRel(options.relativePath);
          if (restrictedArchivePath(scope)) throw new Error('archive-content-search-restricted');
        }
      }

      if (searchContent) {
        await statSafeDirectory(before.root, scope);
        const pending = [scope];
        const entries = [];
        let scanned = 0;
        let filesScanned = 0;
        let bytesReadTotal = 0;
        let truncated = false;
        let skippedOversize = false;
        let skippedUnreadable = false;
        while (pending.length && !truncated) {
          const rel = pending.pop();
          const absoluteDir = rel ? path.join(before.root, ...rel.split('/')) : before.root;
          const directoryIdentity = await statSafeDirectory(before.root, rel);
          let handle;
          try { handle = await fs.opendir(absoluteDir); }
          catch (error) { if (error.code === 'ENOENT') continue; throw error; }
          for await (const item of handle) {
            if (++scanned > MAX_ARCHIVE_SEARCH_SCAN) { truncated = true; break; }
            if (item.name.startsWith('.')) continue;
            const childRel = rel ? `${rel}/${item.name}` : item.name;
            let safe;
            try { safe = allowedRel(childRel); } catch { continue; }
            let info;
            try { info = await fs.lstat(path.join(before.root, ...safe.split('/')), { bigint: true }); }
            catch (error) { if (error.code === 'ENOENT') continue; throw error; }
            const entry = entryFromInfo(item.name, safe, info);
            if (!entry) continue;
            if (entry.type === 'directory') {
              if (!entry.restricted) pending.push(safe);
              continue;
            }
            if (entry.restricted || !['markdown', 'text'].includes(entry.type)) continue;
            if (!entry.readAllowed || entry.size > MAX_ARCHIVE_TEXT_BYTES) { skippedOversize = true; continue; }
            if (++filesScanned > MAX_ARCHIVE_CONTENT_SEARCH_FILES) { truncated = true; break; }
            if (bytesReadTotal + entry.size > MAX_ARCHIVE_CONTENT_SEARCH_BYTES) { truncated = true; break; }

            const opened = await openTrustedFile(before.root, safe, {
              maxBytes: MAX_ARCHIVE_TEXT_BYTES,
              allowExtensions: ARCHIVE_SEARCH_TEXT_EXTENSIONS,
            });
            try {
              if (bytesReadTotal + opened.size > MAX_ARCHIVE_CONTENT_SEARCH_BYTES) { truncated = true; break; }
              if (opened.identity.nlink !== 1n) throw new Error('archive-hardlink-blocked');
              const buffer = Buffer.alloc(opened.size);
              const { bytesRead } = await opened.handle.read(buffer, 0, opened.size, 0);
              const after = await opened.handle.stat({ bigint: true });
              await verifyOpenedEntry(opened, before, after, bytesRead);
              if (bytesRead !== opened.size) throw new Error('archive-content-search-changed-during-read');
              bytesReadTotal += bytesRead;
              let lines;
              try { lines = decodeArchiveText(buffer, false).split(/\r\n|\n|\r/); }
              catch (error) {
                if (!['archive-text-not-valid-encoding', 'archive-text-not-plain-text'].includes(error.message)) throw error;
                skippedUnreadable = true;
                continue;
              }
              for (let index = 0; index < lines.length; index++) {
                const loweredLine = lines[index].toLocaleLowerCase();
                const matchAt = loweredLine.indexOf(needle);
                if (matchAt < 0) continue;
                if (entries.length >= MAX_ARCHIVE_CONTENT_SEARCH_RESULTS) { truncated = true; break; }
                const snippetStart = Math.max(0, matchAt - 80);
                entries.push({
                  name: entry.name,
                  relativePath: safe,
                  type: entry.type,
                  readAllowed: true,
                  linkAllowed: entry.linkAllowed,
                  restricted: false,
                  extension: entry.extension,
                  size: entry.size,
                  matchLine: index + 1,
                  snippet: lines[index].slice(snippetStart, snippetStart + 240),
                });
                break;
              }
            } finally { await opened.handle.close(); }
            if (truncated) break;
          }
          await assertDirectoryStable(before.root, rel, directoryIdentity);
        }
        const after = await requireRoot();
        if (after.bindingId !== before.bindingId || after.identity.dev !== before.identity.dev || after.identity.ino !== before.identity.ino) throw new Error('archive-root-identity-changed');
        return { entries, truncated, skippedOversize, skippedUnreadable };
      }

      const pending = [''];
      const entries = [];
      let scanned = 0;
      let truncated = false;
      while (pending.length && !truncated) {
        const rel = pending.pop();
        const absoluteDir = rel ? path.join(before.root, ...rel.split('/')) : before.root;
        let handle;
        let directoryIdentity;
        try {
          directoryIdentity = await statSafeDirectory(before.root, rel);
          handle = await fs.opendir(absoluteDir);
        } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        for await (const item of handle) {
          if (++scanned > MAX_ARCHIVE_SEARCH_SCAN) { truncated = true; break; }
          if (item.name.startsWith('.')) continue;
          const childRel = rel ? `${rel}/${item.name}` : item.name;
          let safe;
          try { safe = allowedRel(childRel); } catch { continue; }
          let info;
          try { info = await fs.lstat(path.join(before.root, ...safe.split('/')), { bigint: true }); }
          catch (error) { if (error.code === 'ENOENT') continue; throw error; }
          const entry = entryFromInfo(item.name, safe, info);
          if (!entry) continue;
          if (`${entry.name} ${entry.relativePath}`.toLocaleLowerCase().includes(needle)) {
            if (entries.length === MAX_ARCHIVE_SEARCH_RESULTS) { truncated = true; break; }
            entries.push(entry);
          }
          if (entry.type === 'directory') pending.push(safe);
        }
        await assertDirectoryStable(before.root, rel, directoryIdentity);
      }
      const after = await requireRoot();
      if (after.bindingId !== before.bindingId || after.identity.dev !== before.identity.dev || after.identity.ino !== before.identity.ino) throw new Error('archive-root-identity-changed');
      return { entries, truncated };
    },
    async verifyArchiveMarkdownReference(relativePath, expectedBindingId) {
      const rel = allowedRel(relativePath);
      if (!/\.md$/i.test(rel) || restrictedArchivePath(rel)) throw new Error('archive-reference-not-allowed');
      const { root, bindingId } = await requireRoot();
      if (!expectedBindingId || bindingId !== expectedBindingId) throw new Error('archive-reference-binding-changed');
      await assertTrustedRegularFile(root, rel);
      if ((await requireRoot()).bindingId !== bindingId) throw new Error('archive-reference-binding-changed');
      return { relativePath: rel, bindingId };
    },
    async previewArchiveEntry(relativePath, expectedBindingId = null) {
      const before = await requireRoot();
      if (expectedBindingId !== null && before.bindingId !== expectedBindingId) throw new Error('archive-binding-changed-before-read');
      const rel = allowedRel(relativePath);
      if (restrictedArchivePath(rel)) throw new Error('archive-entry-preview-denied');
      await assertNoLinkComponents(before.root, rel);
      const absolute = path.join(before.root, ...rel.split('/'));
      const info = await fs.lstat(absolute, { bigint: true });
      const entry = entryFromInfo(path.basename(rel), rel, info);
      if (!entry) throw new Error('archive-entry-not-readable');
      if (!entry.readAllowed) return { ...entry, previewAllowed: false };
      if (entry.type === 'markdown') {
        const document = await this.readArchiveDocument(rel, null, before.bindingId);
        const current = await requireRoot();
        if (current.bindingId !== before.bindingId || current.identity.dev !== before.identity.dev || current.identity.ino !== before.identity.ino) throw new Error('archive-binding-changed-during-preview');
        return { relativePath: rel, type: 'markdown', text: document.text, truncated: document.truncated,
          ...(document.truncated === false ? { contentSha256: archiveDocumentDigest(document.text) } : {}) };
      }
      if (entry.type === 'image') {
        if (entry.size > MAX_ARCHIVE_IMAGE_BYTES) return { ...entry, previewAllowed: false };
        const opened = await openTrustedFile(before.root, rel, { maxBytes: MAX_ARCHIVE_IMAGE_BYTES, allowExtensions: new Set(IMAGE_EXTENSIONS) });
        try {
          if (opened.identity.nlink !== 1n) throw new Error('archive-hardlink-blocked');
          const buffer = Buffer.alloc(opened.size);
          const { bytesRead } = await opened.handle.read(buffer, 0, opened.size, 0);
          const after = await opened.handle.stat({ bigint: true });
          await verifyOpenedEntry(opened, before, after, bytesRead);
          if (bytesRead !== opened.size) throw new Error('archive-preview-changed-during-read');
          return { relativePath: rel, type: 'image', mimeType: IMAGE_MIME_TYPES[entry.extension], base64: buffer.toString('base64') };
        } finally { await opened.handle.close(); }
      }
      if (entry.type === 'text') {
        const opened = await openTrustedFile(before.root, rel, { allowExtensions: TEXT_EXTENSIONS });
        try {
          if (opened.identity.nlink !== 1n) throw new Error('archive-hardlink-blocked');
          const length = Math.min(opened.size, MAX_ARCHIVE_TEXT_BYTES);
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await opened.handle.read(buffer, 0, length, 0);
          const after = await opened.handle.stat({ bigint: true });
          await verifyOpenedEntry(opened, before, after, bytesRead);
          if (bytesRead !== length) throw new Error('archive-preview-changed-during-read');
          const truncated = opened.size > length;
          return { relativePath: rel, type: 'text', text: decodeArchiveText(buffer, truncated), truncated,
            ...(!truncated && { contentSha256: createHash('sha256').update(buffer).digest('hex') }) };
        } finally { await opened.handle.close(); }
      }
      return { ...entry, previewAllowed: false };
    },
    async readArchiveDocument(relativePath, scopedReaderOverride = null, expectedBindingId = null) {
      const { root, identity, bindingId } = await requireRoot();
      if (expectedBindingId !== null && bindingId !== expectedBindingId) throw new Error('archive-binding-changed-before-read');
      const rel = allowedRel(relativePath);
      if (!/\.md$/i.test(rel)) throw new Error('archive-document-must-be-markdown');
      if (LISTED_ONLY_TOP_DIRS.has(rel.split('/')[0])) throw new Error('archive-document-read-denied');
      await assertNoLinkComponents(root, rel);
      const selectedScopedReader = scopedReaderOverride ?? scopedReader;
      if (selectedScopedReader) {
        const result = await selectedScopedReader({ root, bindingId, relativePath: rel });
        if ((await requireRoot()).bindingId !== bindingId) throw new Error('archive-binding-changed-during-read');
        return result;
      }
      const opened = await openTrustedFile(root, rel);
      try {
        if (opened.identity.nlink !== 1n || opened.size > 512 * 1024) throw new Error('archive-document-file-not-allowed');
        const buffer = Buffer.alloc(opened.size);
        const { bytesRead } = await opened.handle.read(buffer, 0, opened.size, 0);
        const after = await opened.handle.stat({ bigint: true });
        const current = await requireRoot();
        if (bytesRead !== opened.size || Number(after.size) !== opened.size || Number(after.mtimeMs) !== opened.mtimeMs || after.nlink !== 1n || String(after.dev) !== String(opened.identity.dev) || String(after.ino) !== String(opened.identity.ino) || current.identity.dev !== identity.dev || current.identity.ino !== identity.ino || current.bindingId !== bindingId) throw new Error('archive-document-changed-during-read');
        return { relativePath: rel, text: buffer.subarray(0, bytesRead).toString('utf8'), truncated: false };
      } finally { await opened.handle.close(); }
    },
    async getArchiveFileIdentity(relativePath, expectedBindingId) {
      const before = await requireRoot();
      if (!expectedBindingId || before.bindingId !== expectedBindingId) throw new Error('archive-binding-changed-before-read');
      const rel = allowedRel(relativePath);
      await assertNoLinkComponents(before.root, rel);
      const opened = await openTrustedFile(before.root, rel);
      try {
        if (opened.identity.nlink !== 1n) throw new Error('archive-hardlink-blocked');
        const after = await opened.handle.stat({ bigint: true });
        const currentPath = path.join(before.root, ...rel.split('/'));
        const pathStat = await fs.lstat(currentPath, { bigint: true });
        const current = await requireRoot();
        if (after.dev !== opened.identity.dev || after.ino !== opened.identity.ino || after.nlink !== 1n
          || !pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.nlink !== 1n
          || pathStat.dev !== opened.identity.dev || pathStat.ino !== opened.identity.ino
          || current.bindingId !== before.bindingId || current.identity.dev !== before.identity.dev || current.identity.ino !== before.identity.ino) {
          throw new Error('archive-document-changed-during-read');
        }
        return { dev: String(after.dev), ino: String(after.ino) };
      } finally { await opened.handle.close(); }
    },
    async verifyArchiveRecoveryFileDigest(relativePath, expectedBindingId) {
      const before = await requireRoot();
      if (!expectedBindingId || before.bindingId !== expectedBindingId) throw new Error('archive-recovery-binding-changed');
      const rel = allowedRel(relativePath);
      await assertNoLinkComponents(before.root, rel);
      const opened = await openTrustedFile(before.root, rel, { maxBytes: 32 * 1024 * 1024 });
      try {
        if (opened.identity.nlink !== 1n) throw new Error('archive-hardlink-blocked');
        const hash = createHash('sha256');
        let offset = 0;
        const buffer = Buffer.alloc(Math.min(64 * 1024, opened.size));
        while (offset < opened.size) {
          const { bytesRead } = await opened.handle.read(buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
          if (bytesRead === 0) throw new Error('archive-recovery-file-changed');
          hash.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        await assertNoLinkComponents(before.root, rel);
        const pathStat = await fs.lstat(path.join(before.root, ...rel.split('/')), { bigint: true });
        await verifyOpenedEntry(opened, before, pathStat, offset);
        return hash.digest('hex');
      } finally { await opened.handle.close(); }
    },
    async previewArchiveConnection(expectedBindingId) {
      if (typeof expectedBindingId !== 'string' || !expectedBindingId) throw new Error('archive-binding-invalid');
      return this.syncArchiveCards(expectedBindingId, { preview: true });
    },
    async syncArchiveCards(expectedBindingId = null, { preview = false, expectedDigest = null } = {}) { return serializeMutation(async () => {
      const bound = await requireRoot();
      if (expectedBindingId !== null && bound.bindingId !== expectedBindingId) throw new Error('archive-sync-binding-changed');
      const definitions = [];
      const issues = [];
      const projects = [];
      const pendingProjects = new Map();
      const projectIdentity = name => name.normalize('NFKC').toLowerCase();
      const ambiguousProjects = new Map();
      const listBoundDirectory = async (relativePath) => listEntries(bound.root, relativePath, { requireDirectory: true });
      const addProject = (projectName, relativePaths, definition, conflicts) => {
        const identity = projectIdentity(projectName);
        const prior = pendingProjects.get(identity);
        if (prior) {
          prior.relativePaths.push(...relativePaths);
          prior.blocked = true;
          ambiguousProjects.set(identity, prior.name);
          issues.push({ code: 'duplicate-project', path: relativePaths[0],
            message: `同名项目「${prior.name}」也出现在 ${prior.relativePaths[0]}。请核对两处来源。` });
          return;
        }
        const project = { name: projectName, relativePaths, description: definition.description,
          descriptionSource: definition.descriptionSource ?? '系统默认说明', sources: definition.sources, blocked: conflicts };
        pendingProjects.set(identity, project);
        projects.push(project);
        definitions.push(definition);
      };
      const eligibleAgent = (id) => {
        const agent = db.prepare('SELECT status,project_name FROM agents WHERE id=?').get(id);
        return !!agent && agent.status === 'enabled' && agent.project_name == null;
      };
      const archiveReady = eligibleAgent(ARCHIVE_AGENT_ID);
      const projectReady = eligibleAgent(PROJECT_MANAGER_ID);
      if (archiveReady) {
        const archiveSections = [];
        for (const section of ARCHIVE_OVERVIEW_SECTIONS) {
          try {
            const stat = await fs.lstat(path.join(bound.root, section.relativePath), { bigint: true });
            if (stat.isDirectory() && !stat.isSymbolicLink()) {
              const sourceEntries = (await listEntries(bound.root, section.relativePath)).filter((entry) => entry.type === 'markdown' && !entry.restricted);
              archiveSections.push({ relativePath: section.relativePath, label: section.label, sources: [
                { relativePath: section.relativePath, label: section.label },
                ...sourceEntries.map((entry) => ({ relativePath: entry.relativePath, label: entry.name })),
              ] });
            }
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        definitions.push({ kind: 'archive', key: 'archive:default', agentId: ARCHIVE_AGENT_ID, title: '协作档案', projectName: null, description: BOUND_ARCHIVE_CARD_DESCRIPTION, defaultId: DEFAULT_ARCHIVE_CARD_ID, sources: archiveSections.map(({ relativePath, label }) => ({ relativePath, label })) });
        for (const section of archiveSections) definitions.push({ kind: 'archive', key: `archive:${section.relativePath}`, agentId: ARCHIVE_AGENT_ID, title: section.label, projectName: null, description: `${section.label}档案分类。`, sources: section.sources });
      }
      if (projectReady) {
        let projectDirs = [];
        try { projectDirs = (await listEntries(bound.root, '02-项目档案')).filter((entry) => entry.type === 'directory'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const indexedSummaries = new Map();
        try {
          const index = await this.readArchiveDocument('02-项目档案/README.md', null, bound.bindingId);
          for (const line of index.text.split(/\r?\n/)) {
            const match = line.match(/^\s*[-*]\s+\[([^\]]+)\]\(([^)]+)\)\s*[:：-]\s*(.+?)\s*$/);
            if (!match) continue;
            const target = match[2].split(/[?#]/, 1)[0].replace(/\\/g, '/').replace(/^\.\//, '');
            const targetParts = target.split('/').filter(Boolean);
            if (targetParts.length < 2 || targetParts.some((part) => part === '.' || part === '..')) continue;
            const folderName = targetParts[0];
            if (!projectDirs.some((entry) => entry.name === folderName)) continue;
            const summary = match[3].replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '').trim();
            if (summary) indexedSummaries.set(folderName, { description: summary.slice(0, 240), source: '02-项目档案/README.md' });
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        const mappedProjectDirs = new Set();
        const isActiveProjectAlias = (name) => name === ACTIVE_PROJECT_NAME || LEGACY_ACTIVE_PROJECT_NAMES.includes(name);
        for (const dir of projectDirs) {
          if (/^(?:未来项目|项目导航|项目索引|项目目录|00-跨项目现状)$/u.test(dir.name)) continue;
          const projectName = isActiveProjectAlias(dir.name) ? ACTIVE_PROJECT_NAME : dir.name;
          if (mappedProjectDirs.has(projectName)) continue;
          mappedProjectDirs.add(projectName);
          const physicalDirs = projectName === ACTIVE_PROJECT_NAME
            ? projectDirs.filter((item) => isActiveProjectAlias(item.name))
            : [dir];
          const sources = [];
          const mappedRoles = [];
          const roleIssues = [];
          for (const physicalDir of physicalDirs) {
            const entries = await listEntries(bound.root, physicalDir.relativePath);
            const usable = entries.filter((entry) => entry.type !== 'directory' && !entry.restricted);
            const mapping = await resolveProjectArchiveRoles(physicalDir.relativePath, entries, listBoundDirectory);
            roleIssues.push(...mapping.issues);
            mappedRoles.push(...mapping.sources);
            if (!usable.length && !mapping.sources.length) continue;
            sources.push({ relativePath: physicalDir.relativePath, label: projectName });
          }
          if (!sources.length) { issues.push(...roleIssues); continue; }
          for (const [role, fallbackPath, label] of [
            ['status', '02-计划与当前状态/当前状态.md', '当前状态'],
            ['decisions', '03-决策台账/决策台账.md', '决策台账'],
          ]) {
            const candidates = mappedRoles.filter(item => item.role === role);
            if (candidates.length > 1) roleIssues.push({ code: 'duplicate-role', path: sources[0].relativePath,
              message: `${label}有多个候选：${candidates.map(item => item.relativePath).join('、')}。` });
            if (physicalDirs.length > 1 && candidates.length === 0) issues.push({ code: 'missing-role',
              path: `${sources[0].relativePath}/${fallbackPath}`, message: `未找到“${label}”文件。` });
          }
          issues.push(...roleIssues.filter(issue => physicalDirs.length === 1 || issue.code !== 'missing-role'));
          sources.push(...mappedRoles.map(({ relativePath, label }) => ({ relativePath, label })));
          const hasProjectDocuments = mappedRoles.some(item => item.role === 'entry' || item.role === 'status');
          const indexedSummary = indexedSummaries.get(projectName) ?? physicalDirs.map((item) => indexedSummaries.get(item.name)).find(Boolean);
          const description = indexedSummary?.description ?? (hasProjectDocuments ? `${projectName}项目档案。` : '项目入口和当前状态待补。');
          const descriptionSource = indexedSummary?.source ?? (hasProjectDocuments
            ? sources.map(item => item.relativePath).join('、') : '系统根据档案结构生成');
          addProject(projectName, physicalDirs.map(item => item.relativePath),
            { kind: 'project', key: `project:${projectName}`, agentId: PROJECT_MANAGER_ID, title: projectName, projectName, description, descriptionSource, defaultId: projectName === ACTIVE_PROJECT_NAME ? DEFAULT_WORKBENCH_CARD_ID : null, sources },
            roleIssues.some(issue => issue.code === 'duplicate-role'));
        }
        const personalProjectDirs = await listEntries(bound.root, '04-项目档案');
        for (const dir of personalProjectDirs) {
          if (dir.type !== 'directory' || dir.restricted) continue;
          const entries = await listEntries(bound.root, dir.relativePath);
          const documents = entries.filter(entry => entry.type === 'markdown' && !entry.restricted && entry.readAllowed);
          const entry = documents.find(doc => doc.name.toLowerCase() === '00-项目入口.md');
          if (!entry) continue;
          let name = dir.name;
          if (/^(?:当前项目|项目-\d{2}(?:-.+)?)$/u.test(name)) {
            const document = await this.readArchiveDocument(entry.relativePath, null, bound.bindingId);
            const heading = /^# ([^\r\n]+)/u.exec(document.text)?.[1];
            const title = name === '当前项目' ? heading?.replace(/\s*[｜|]\s*项目入口\s*$/u, '') : heading;
            const displayed = title?.replace(/\\([\\`*_{}\[\]()<>!|])/gu, '$1').trim();
            if (!displayed || displayed === '项目入口' || displayed.length > 160) continue;
            name = displayed;
          }
          const projectName = isActiveProjectAlias(name) ? ACTIVE_PROJECT_NAME : name;
          const mapping = await resolveProjectArchiveRoles(dir.relativePath, entries, listBoundDirectory);
          issues.push(...mapping.issues);
          const sources = [{ relativePath: dir.relativePath, label: projectName },
            ...mapping.sources.map(({ relativePath, label }) => ({ relativePath, label }))];
          addProject(projectName, [dir.relativePath], { kind: 'project', key: `project:${projectName}`, agentId: PROJECT_MANAGER_ID, title: projectName, projectName,
            description: '查看项目入口、目标与当前状态。', descriptionSource: entry.relativePath, defaultId: projectName === ACTIVE_PROJECT_NAME ? DEFAULT_WORKBENCH_CARD_ID : null, sources },
            mapping.issues.some(issue => issue.code === 'duplicate-role'));
        }
      }
      const afterScan = await requireRoot();
      if (afterScan.bindingId !== bound.bindingId || afterScan.identity.dev !== bound.identity.dev || afterScan.identity.ino !== bound.identity.ino) throw new Error('archive-binding-changed-during-sync');
      if (preview || expectedDigest !== null) {
        const archiveCard = definitions.find(item => item.key === 'archive:default');
        const sections = (archiveCard?.sources ?? []).map(section => {
          const definition = definitions.find(item => item.key === `archive:${section.relativePath}`);
          return { ...section, description: definition?.description ?? `${section.label}档案分类。`,
            descriptionSource: '系统根据档案分类生成' };
        });
        const digest = createHash('sha256').update(JSON.stringify([bound.bindingId, definitions, projects, issues]), 'utf8').digest('hex');
        if (preview) return { digest, archiveCard: archiveCard ? { title: archiveCard.title, description: archiveCard.description,
          descriptionSource: '系统默认说明', sources: archiveCard.sources } : null, sections, projects, issues };
        if (expectedDigest !== digest) throw new Error('archive-connection-plan-changed');
      }
      return store.transaction(() => {
        if (readLocation.get()?.binding_id !== bound.bindingId) throw new Error('archive-binding-changed-during-sync');
        let created = 0;
        let matched = 0;
        let skipped = projects.filter(project => project.blocked).length;
        const at = new Date().toISOString();
        for (const definition of definitions) {
          if (definition.kind === 'project' && pendingProjects.get(projectIdentity(definition.projectName))?.blocked) continue;
          let card = null;
          const legacyKeys = definition.kind === 'project' && definition.projectName === ACTIVE_PROJECT_NAME
            ? LEGACY_ACTIVE_PROJECT_NAMES.map((name) => db.prepare('SELECT card_id FROM archive_workspace_sync_keys WHERE stable_key=?').get(`project:${name}`)).filter(Boolean)
            : [];
          const savedKey = db.prepare('SELECT card_id FROM archive_workspace_sync_keys WHERE stable_key=?').get(definition.key);
          const keyCardIds = new Set([savedKey?.card_id, ...legacyKeys.map((key) => key.card_id)].filter(Boolean));
          if (keyCardIds.size > 1) { skipped++; continue; }
          const priorKeyId = keyCardIds.values().next().value;
          if (savedKey) {
            card = db.prepare('SELECT id,deleted_at,archived_at,project_name FROM workbench_cards WHERE id=? AND responsible_agent_id=?').get(savedKey.card_id, definition.agentId);
            if (!card || card.deleted_at || card.project_name !== definition.projectName) { skipped++; continue; }
          } else if (priorKeyId) {
            card = db.prepare('SELECT id,deleted_at,archived_at,project_name FROM workbench_cards WHERE id=? AND responsible_agent_id=?').get(priorKeyId, definition.agentId);
            if (!card || card.deleted_at || card.project_name !== definition.projectName) { skipped++; continue; }
          } else if (definition.defaultId) {
            card = db.prepare('SELECT id,deleted_at,archived_at,project_name FROM workbench_cards WHERE id=? AND responsible_agent_id=?').get(definition.defaultId, definition.agentId);
            if (card?.deleted_at || (card && card.project_name !== definition.projectName)) { skipped++; continue; }
          }
          if (!card) {
            const candidates = definition.kind === 'project'
              ? db.prepare('SELECT id,deleted_at,archived_at,project_name FROM workbench_cards WHERE responsible_agent_id=? AND project_name IS ? ORDER BY id').all(definition.agentId, definition.projectName)
              : db.prepare('SELECT id,deleted_at,archived_at,project_name FROM workbench_cards WHERE responsible_agent_id=? AND project_name IS ? AND title=? ORDER BY id').all(definition.agentId, definition.projectName, definition.title);
            if (candidates.length > 1) { skipped++; continue; }
            card = candidates[0] ?? null;
            if (card?.deleted_at) { skipped++; continue; }
          }
          if (!card) {
            const id = randomUUID();
            db.prepare(`INSERT INTO workbench_cards (id,title,project_name,responsible_agent_id,description,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?)`).run(id, definition.title, definition.projectName, definition.agentId, definition.description, at, at);
            card = { id };
            created++;
          } else {
            matched++;
            const placeholder = definition.defaultId === DEFAULT_ARCHIVE_CARD_ID
              ? '默认占位卡片；尚未连接真实协作档案或档案索引。'
              : definition.defaultId === DEFAULT_WORKBENCH_CARD_ID ? `${ACTIVE_PROJECT_NAME}默认项目卡片；不连接外部项目账号或数据源。` : null;
            if (placeholder) {
              const current = db.prepare('SELECT description,archived_at FROM workbench_cards WHERE id=? AND deleted_at IS NULL').get(card.id);
              const hasHandoffs = db.prepare('SELECT 1 FROM workbench_handoffs WHERE card_id=? LIMIT 1').get(card.id);
              if (current?.description === placeholder && current.archived_at === null && !hasHandoffs) db.prepare('UPDATE workbench_cards SET description=?,updated_at=? WHERE id=? AND deleted_at IS NULL AND archived_at IS NULL').run(definition.description, at, card.id);
            }
          }
          db.prepare('INSERT OR IGNORE INTO archive_workspace_sync_keys(stable_key,card_id,agent_id,created_at) VALUES(?,?,?,?)').run(definition.key, card.id, definition.agentId, at);
          db.prepare('DELETE FROM archive_workspace_card_sources WHERE card_id=? AND binding_id=?').run(card.id, bound.bindingId);
          for (const source of definition.sources) db.prepare(`INSERT OR IGNORE INTO archive_workspace_card_sources(card_id,relative_path,label,binding_id,stable_key,created_at)
            VALUES(?,?,?,?,?,?)`).run(card.id, source.relativePath, source.label, bound.bindingId, definition.key, at);
        }
        return { created, matched, skipped, ...(ambiguousProjects.size ? { ambiguousProjectNames: [...ambiguousProjects.values()] } : {}) };
      });
    }); },
    async listArchiveCardSources(cardId, expectedBindingId = null) {
      requireCard(cardId);
      const bound = await requireRoot();
      if (expectedBindingId !== null && bound.bindingId !== expectedBindingId) throw new Error('archive-binding-changed-before-read');
      const sources = db.prepare('SELECT relative_path AS relativePath,label FROM archive_workspace_card_sources WHERE card_id=? AND binding_id=? ORDER BY relative_path').all(cardId, bound.bindingId);
      const current = await requireRoot();
      if (current.bindingId !== bound.bindingId || current.identity.dev !== bound.identity.dev || current.identity.ino !== bound.identity.ino) throw new Error('archive-binding-changed-during-source-list');
      return sources;
    },
    listCardArchiveLinks(cardId) {
      requireCard(cardId);
      return db.prepare('SELECT rel_path AS relativePath FROM archive_workspace_card_links WHERE card_id=? ORDER BY rel_path').all(cardId);
    },
    async cardArchivePassages(cardId, request) {
      const list = () => {
        requireCard(cardId);
        return db.prepare(`SELECT id,binding_id AS bindingId,rel_path AS relativePath,start_line AS startLine,
          end_line AS endLine,content_sha256 AS contentSha256,created_at AS createdAt
          FROM archive_workspace_card_passages WHERE card_id=? ORDER BY rel_path,start_line,end_line,created_at DESC,id`).all(cardId);
      };
      const exact = (...keys) => request && typeof request === 'object' && !Array.isArray(request)
        && Reflect.ownKeys(request).length === keys.length && keys.every((key) => Object.hasOwn(request, key));
      if (request?.operation === 'list' && exact('operation')) return list();
      if (request?.operation === 'remove' && exact('operation', 'id') && typeof request.id === 'string' && request.id.length > 0 && request.id.length <= 80) {
        return serializeMutation(() => {
          requireCard(cardId);
          db.prepare('DELETE FROM archive_workspace_card_passages WHERE card_id=? AND id=?').run(cardId, request.id);
          return list();
        });
      }
      if (request?.operation !== 'save' || !exact('operation', 'relativePath', 'bindingId', 'contentSha256', 'startLine', 'endLine')
        || typeof request.relativePath !== 'string' || request.relativePath.length > 1024
        || typeof request.bindingId !== 'string' || !request.bindingId || request.bindingId.length > 120
        || typeof request.contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(request.contentSha256)
        || !validArchiveLineRange(request.startLine, request.endLine, Number.MAX_SAFE_INTEGER)) throw new Error('archive-passage-input-invalid');
      return serializeMutation(async () => {
        requireCard(cardId);
        const { bindingId } = await requireRoot();
        if (bindingId !== request.bindingId) throw new Error('archive-binding-changed-before-read');
        const relativePath = allowedRel(request.relativePath);
        const document = await this.readArchiveDocument(relativePath, null, bindingId);
        if (document.truncated !== false || archiveDocumentDigest(document.text) !== request.contentSha256) throw new Error('archive-passage-version-changed');
        const { startLine, endLine, contentSha256 } = request;
        const lines = archiveDocumentLines(document.text);
        if (!validArchiveLineRange(startLine, endLine, lines.length) || !lines.slice(startLine - 1, endLine).some((line) => line.trim())) {
          throw new Error('archive-passage-lines-invalid');
        }
        return store.transaction(() => {
          if (db.prepare('SELECT binding_id FROM archive_workspace_location WHERE id=1').get()?.binding_id !== bindingId) {
            throw new Error('archive-binding-changed-during-link');
          }
          const saved = list();
          if (saved.some((row) => row.bindingId === bindingId && row.relativePath === relativePath && row.startLine === startLine
            && row.endLine === endLine && row.contentSha256 === contentSha256)) return saved;
          if (saved.length >= 100) throw new Error('archive-passage-limit');
          db.prepare(`INSERT INTO archive_workspace_card_passages(id,card_id,binding_id,rel_path,start_line,end_line,content_sha256,created_at)
            VALUES(?,?,?,?,?,?,?,?)`).run(randomUUID(), cardId, bindingId, relativePath, startLine, endLine, contentSha256, new Date().toISOString());
          return list();
        });
      });
    },
    async saveCardArchiveLink(cardId, relativePath, expectedBindingId = null) { return serializeMutation(async () => {
      await saveLinkInMutation(cardId, relativePath, expectedBindingId);
      return this.listCardArchiveLinks(cardId);
    }); },
    removeCardArchiveLink(cardId, relativePath, expectedBindingId = null) { return serializeMutation(async () => {
      if (expectedBindingId !== null && expectedBindingId !== readLocation.get()?.binding_id) throw new Error('archive-reference-binding-changed');
      requireCard(cardId);
      const rel = allowedRel(relativePath);
      db.prepare('DELETE FROM archive_workspace_card_links WHERE card_id=? AND rel_path=?').run(cardId, rel);
      return this.listCardArchiveLinks(cardId);
    }); },
  };
}
