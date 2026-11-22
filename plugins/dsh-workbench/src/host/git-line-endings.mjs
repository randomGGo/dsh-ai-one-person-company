import { execFileSync } from 'node:child_process';

const lineEndingValues = new Map([
  ['core.autocrlf', new Set(['true', 'false', 'input'])],
  ['core.eol', new Set(['lf', 'crlf', 'native'])],
]);

export function readGitLineEndingArgs(root) {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'XDG_CONFIG_HOME', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  let settings;
  try {
    // Read only the effective line-ending preferences. Git operations that inspect content
    // still use their isolated environment and never load these configuration files directly.
    settings = execFileSync('git', ['--no-pager', 'config', '--null', '--includes', '--type=bool-or-str',
      '--get-regexp', '^core\\.(autocrlf|eol)$'], {
      cwd: root, env, timeout: 3000, maxBuffer: 4096, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error) {
    if (error.status === 1 && !error.stdout?.length) return [];
    throw error;
  }
  const effective = new Map();
  for (const setting of settings.split('\0').filter(Boolean)) {
    const separator = setting.indexOf('\n');
    if (separator === -1) throw new Error('git-line-ending-setting-invalid');
    effective.set(setting.slice(0, separator), setting.slice(separator + 1).toLowerCase());
  }
  const args = [];
  for (const [key, value] of effective) {
    if (!lineEndingValues.get(key)?.has(value)) throw new Error('git-line-ending-setting-invalid');
    args.push('-c', `${key}=${value}`);
  }
  return args;
}
