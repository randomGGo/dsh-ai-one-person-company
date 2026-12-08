import fs from 'node:fs';
import path from 'node:path';

export const LIVE_UPDATE_PROTOCOL = 1;
export const LIVE_UPDATE_QUEUE_PROTOCOL = 1;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function hasUnfinishedLiveQueueCheckpoint(stateDir) {
  const journal = path.join(stateDir, 'safe-start', 'live-active.json');
  let stat;
  try { stat = fs.lstatSync(journal); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 32 * 1024) {
    throw new Error('live-update-queue-checkpoint-journal-invalid');
  }
  const record = JSON.parse(fs.readFileSync(journal, 'utf8'));
  return record?.queueCheckpoint !== undefined && record.phase !== 'finished';
}

export function liveUpdateHoldPath(stateDir) {
  return path.join(stateDir, 'live-update-hold.json');
}

export function readLiveUpdateHold(stateDir) {
  const file = liveUpdateHoldPath(stateDir);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024) {
    throw new Error('workbench-live-update-hold-invalid');
  }
  const hold = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (hold?.version !== LIVE_UPDATE_PROTOCOL || !UUID.test(hold.operationId ?? '')) {
    throw new Error('workbench-live-update-hold-invalid');
  }
  return hold.operationId;
}
