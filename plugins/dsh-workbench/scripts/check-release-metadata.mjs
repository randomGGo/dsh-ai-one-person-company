import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const release = JSON.parse(fs.readFileSync(path.join(root, 'src/release/current.json'), 'utf8'));
const dshPeerVersions = Object.entries(pkg.peerDependencies ?? {})
  .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
  .map(([, version]) => version);
if (typeof release.title !== 'string' || !release.title.trim()) throw new Error('Release title is required.');
for (const key of ['changes', 'limitations', 'installSteps', 'rollbackSteps']) {
  const items = release[key];
  if (!Array.isArray(items) || !items.length || items.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Release ${key} must contain at least one non-empty instruction.`);
  }
}
if (release.channel !== 'local-internal') throw new Error('This release center only accepts a local internal release record.');
if (!dshPeerVersions.length || dshPeerVersions.some((version) => version !== release.dshCompatibility)) {
  throw new Error(`Release DSH compatibility ${release.dshCompatibility} does not match all package peer versions.`);
}
process.stdout.write(`release metadata matches ${pkg.name} ${pkg.version}; DSH ${release.dshCompatibility}; local-internal channel\n`);
