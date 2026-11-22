import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function publishSafeStartHealth({ stateDir, version, dshCompatibility, hostUrl }) {
  const challenge = process.env.WORKBENCH_SAFE_START_CHALLENGE;
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(challenge ?? '')) return;
  const runDir = path.join(stateDir, 'safe-start', 'runs', challenge);
  const normalize = (file) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  if (!fs.lstatSync(runDir).isDirectory() || normalize(fs.realpathSync(runDir)) !== normalize(runDir)) throw new Error('safe-start-run-path-invalid');
  const host = fileURLToPath(hostUrl);
  const installedHost = fs.realpathSync(host);
  if (path.basename(installedHost) !== 'index.mjs' || path.basename(path.dirname(installedHost)) !== 'dist') throw new Error('safe-start-host-entry-unknown');
  const hostHash = createHash('sha256').update(fs.readFileSync(installedHost)).digest('hex');
  const temporary = path.join(runDir, `host-ready-${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify({ challenge, version, dshCompatibility, hostHash, pid: process.pid }), { flag: 'wx', flush: true });
  fs.renameSync(temporary, path.join(runDir, 'host-ready.json'));
}
