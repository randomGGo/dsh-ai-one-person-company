import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { developmentDistPath, mainRepositoryRoot, pluginRoot, releaseArtifactDir, releaseOutputPath, testTempRoot } from './artifact-paths.mjs';

test('plugin artifacts resolve from the shared repository root', () => {
  const repository = mainRepositoryRoot(pluginRoot);
  assert.equal(path.basename(developmentDistPath(repository)), 'dist');
  assert.equal(path.relative(repository, developmentDistPath(repository)).startsWith('.work'), true);
  assert.equal(path.relative(repository, testTempRoot(repository)).startsWith('.work'), true);
  assert.deepEqual(path.relative(repository, releaseArtifactDir('0.1.75', 'a'.repeat(40), repository)).split(path.sep),
    ['插件版本', '0.1.75', 'a'.repeat(40)]);
});

test('release artifact paths reject invalid version and commit identities', () => {
  assert.throws(() => releaseArtifactDir('../escape', 'a'.repeat(40)), /release-artifact-identity-invalid/);
  assert.throws(() => releaseArtifactDir('0.1.0', 'not-a-commit'), /release-artifact-identity-invalid/);
});

test('linked worktrees resolve artifacts to the main repository', () => {
  const tempParent = testTempRoot(mainRepositoryRoot(pluginRoot));
  fs.mkdirSync(tempParent, { recursive: true });
  const fixture = fs.mkdtempSync(path.join(tempParent, 'artifact-paths-'));
  try {
    const repository = path.join(fixture, 'repository');
    const worktree = path.join(fixture, 'worktree');
    const scripts = path.join(repository, 'plugins', 'dsh-workbench', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(path.join(repository, 'source.txt'), 'fixture\n');
    fs.writeFileSync(path.join(scripts, 'artifact-paths.mjs'), 'fixture\n');
    const git = (...args) => execFileSync('git', args, { cwd: repository, stdio: 'ignore', windowsHide: true });
    git('init', '--quiet');
    git('-c', 'user.name=Artifact Test', '-c', 'user.email=artifact-test@example.invalid', 'add', '.');
    git('-c', 'user.name=Artifact Test', '-c', 'user.email=artifact-test@example.invalid', 'commit', '--quiet', '-m', 'fixture');
    git('worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');

    const worktreeScripts = path.join(worktree, 'plugins', 'dsh-workbench', 'scripts');
    assert.equal(mainRepositoryRoot(worktreeScripts), repository);
    const dist = developmentDistPath(repository, worktreeScripts);
    assert.equal(path.relative(repository, dist).split(path.sep)[0], '.work');
    assert.notEqual(dist, developmentDistPath(repository, scripts));
    const directory = releaseArtifactDir('0.1.75', 'a'.repeat(40), repository);
    assert.throws(() => releaseOutputPath(directory, path.join(worktree, 'plugin.zip')), /outside-version-directory/);
    const zip = path.join(directory, 'plugin.zip');
    assert.equal(releaseOutputPath(directory, zip), zip);
    assert.equal(fs.existsSync(directory), true);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
