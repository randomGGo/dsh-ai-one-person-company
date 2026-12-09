import fs from 'node:fs';
import path from 'node:path';
import { createDesktopVideoAdapter } from './video-desktop-adapter.mjs';
import { hasVideoTaskGoal } from '../shared/video-editing-readiness.mjs';

const APPROVAL_MS = 15 * 60_000;

function localPath(value) {
  return typeof value === 'string' && value.length <= 1024 && path.isAbsolute(value)
    && !/^\\\\/.test(value) && !value.includes('\0');
}

export function createVideoTaskWorkspace({ store, stateDir, isOwnerAction, canRender = () => true,
  canSelectOutputDirectory = () => false, pickOutputDirectory, readTeam, fillTeam }) {
  const approvals = new Map();
  const running = new Map();
  function originalTask(handoffId) {
    const task = typeof handoffId === 'string' ? store.getHandoff(handoffId) : null;
    if (!task?.cardId || !store.getCard(task.cardId)?.projectName || task.snapshot?.purpose === 'query'
      || (!hasVideoTaskGoal(task.goal) && task.snapshot?.archiveRecovery?.operatingVideo !== true
        && !store.hasOperatingVideoTask(task.id, task.cardId))) throw new Error('video-original-task-unavailable');
    return task;
  }
  function requireOwner(handoffId) {
    if (!isOwnerAction()) throw new Error('video-owner-required');
    return originalTask(handoffId);
  }
  function readAuthorization({ handoffId, sourcePath, outputDirectory }) {
    const task = originalTask(handoffId);
    const scope = approvals.get(handoffId);
    if (!scope || scope.expiresAt <= Date.now() || scope.cardId !== task.cardId || store.getCard(task.cardId)?.projectName !== scope.projectName
      || scope.sourcePath !== sourcePath || scope.outputDirectory !== outputDirectory) return null;
    try {
      const source = fs.lstatSync(sourcePath);
      const output = fs.lstatSync(outputDirectory);
      if (!source.isFile() || source.isSymbolicLink() || source.dev !== scope.sourceDevice || source.ino !== scope.sourceInode
        || source.size !== scope.sourceSize || source.mtimeMs !== scope.sourceModified
        || !output.isDirectory() || output.isSymbolicLink() || output.dev !== scope.outputDevice || output.ino !== scope.outputInode) return null;
    } catch { return null; }
    return scope;
  }
  const desktop = createDesktopVideoAdapter({ stateDir, isOwnerAction,
    readTaskAuthorization: request => {
      const scope = readAuthorization(request);
      return scope ? { handoffId: scope.handoffId, projectName: scope.projectName, readPaths: [scope.sourcePath],
        writeDirectory: scope.outputDirectory } : null;
    },
    authorizeTask: request => canRender() ? readAuthorization(request) : null });

  async function prepareVideoTaskPaths({ handoffId, sourcePath, outputDirectory, confirmed } = {}) {
    const task = requireOwner(handoffId);
    if (confirmed !== true || !localPath(sourcePath) || !localPath(outputDirectory)) throw new Error('video-task-scope-confirmation-required');
    const [sourceInfo, destInfo] = await Promise.all([fs.promises.lstat(sourcePath), fs.promises.lstat(outputDirectory)]);
    const [source, output] = await Promise.all([fs.promises.realpath(sourcePath), fs.promises.realpath(outputDirectory)]);
    if (sourceInfo.isSymbolicLink() || destInfo.isSymbolicLink() || !sourceInfo.isFile() || !destInfo.isDirectory()
      || !localPath(source) || !localPath(output) || path.resolve(sourcePath) !== path.resolve(source)
      || path.resolve(outputDirectory) !== path.resolve(output)
      || path.extname(source).toLowerCase() !== '.mp4' || sourceInfo.nlink !== 1) throw new Error('video-local-path-invalid');
    if (originalTask(task.id).cardId !== task.cardId) throw new Error('video-original-task-changed');
    const authorization = { status: 'approved', handoffId: task.id, cardId: task.cardId,
      projectName: store.getCard(task.cardId).projectName, sourcePath: source,
      outputDirectory: output, expiresAt: Date.now() + APPROVAL_MS };
    approvals.set(task.id, { ...authorization, sourceDevice: sourceInfo.dev, sourceInode: sourceInfo.ino,
      sourceSize: sourceInfo.size, sourceModified: sourceInfo.mtimeMs, outputDevice: destInfo.dev, outputInode: destInfo.ino });
    return authorization;
  }

  const actions = {
    prepareVideoTaskPaths,
    async getVideoTaskState(input) {
      const task = requireOwner(input?.handoffId);
      const scope = approvals.get(input.handoffId);
      const state = await desktop.getTaskState({ handoffId: input.handoffId,
        sourcePath: input.sourcePath ?? scope?.sourcePath, outputDirectory: input.outputDirectory ?? scope?.outputDirectory });
      return { ...state, canSelectOutputDirectory: canSelectOutputDirectory(),
        ...(readTeam && { videoTeam: readTeam(task.cardId).videoTeam }) };
    },
    async ensureVideoTaskTeam({ handoffId } = {}) {
      const task = requireOwner(handoffId);
      if (typeof fillTeam !== 'function' || !canRender()) throw new Error('video-team-unavailable');
      return fillTeam(task.cardId);
    },
    async selectVideoTaskOutputDirectory({ handoffId } = {}) {
      const task = requireOwner(handoffId);
      if (!canSelectOutputDirectory() || typeof pickOutputDirectory !== 'function') throw new Error('video-output-directory-picker-unavailable');
      const directory = await pickOutputDirectory();
      if (originalTask(task.id).cardId !== task.cardId) throw new Error('video-original-task-changed');
      return directory;
    },
    openVideoTaskArtifact(input) { requireOwner(input?.handoffId); return desktop.openArtifact(input); },
    async renderVideoTask(input) {
      const task = requireOwner(input?.handoffId);
      if (running.has(task.id)) return { status: 'running' };
      if (!canRender()) return { status: 'blocked', reason: 'video-workbench-maintenance' };
      if (readTeam && !readTeam(task.cardId).ready) return { status: 'blocked', reason: 'video-team-incomplete' };
      const work = desktop.renderVideo(input);
      running.set(task.id, work);
      try { return await work; } finally { running.delete(task.id); }
    },
  };
  return { actions, isRunning: () => running.size > 0, configuration: desktop.configuration,
    async close() {
      approvals.clear();
      await Promise.allSettled(running.values());
      await desktop.close();
    } };
}
