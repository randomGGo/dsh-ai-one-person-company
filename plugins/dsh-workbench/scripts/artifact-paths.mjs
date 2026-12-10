import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function mainRepositoryRoot(from = pluginRoot) {
  const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: from, encoding: 'utf8', windowsHide: true }).trim();
  return path.dirname(fs.realpathSync(path.resolve(from, commonDir)));
}

export function developmentDistPath(repository = mainRepositoryRoot(), from = pluginRoot, plugin = 'dsh-workbench') {
  const git = (arg) => execFileSync('git', ['rev-parse', arg], { cwd: from, encoding: 'utf8', windowsHide: true }).trim();
  const checkout = fs.realpathSync(git('--show-toplevel'));
  const key = createHash('sha256').update(checkout).digest('hex').slice(0, 16);
  return path.join(repository, '.work', 'plugin-artifacts', key, git('HEAD'), plugin, 'dist');
}

export function stagePackageMetadata(source, dist) {
  const target = path.dirname(dist);
  const { files } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  const entries = files.filter((entry) => entry !== 'dist/*').map((entry) => entry.replace(/\/\*\.json$/, ''));
  for (const entry of ['package.json', ...entries]) {
    fs.cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
  }
}

export function releaseArtifactDir(version, commit, repository = mainRepositoryRoot()) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(version)
    || !/^[a-f0-9]{40}$/i.test(commit)) throw new Error('release-artifact-identity-invalid');
  return path.join(repository, '插件版本', version, commit.toLowerCase());
}

export function releaseOutputPath(directory, output) {
  const name = path.relative(directory, output);
  if (!path.isAbsolute(output) || name !== path.basename(name) || path.extname(name).toLowerCase() !== '.zip') {
    throw new Error('release-artifact-output-outside-version-directory');
  }
  // Verify the repository-local parents before descending into each one.
  const paths = [path.dirname(path.dirname(directory)), path.dirname(directory), directory];
  for (const parent of paths) {
    try { fs.mkdirSync(parent); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('release-artifact-directory-redirected');
  }
  return path.join(directory, name);
}

export function testTempRoot(repository = mainRepositoryRoot()) {
  return path.join(repository, '.work', 'test-temp');
}
