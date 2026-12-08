import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function createGitHubCliTrafficCredential({ runCommand = run } = {}) {
  return {
    async getGitHubToken({ scope } = {}) {
      if (scope !== 'repo-traffic-read') return null;
      try {
        const { stdout } = await runCommand('gh', ['auth', 'token', '--hostname', 'github.com'], {
          env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_TOKEN: '', GITHUB_TOKEN: '' },
          timeout: 4_000, windowsHide: true, maxBuffer: 4096, encoding: 'utf8',
        });
        const token = stdout.trim();
        return /^[A-Za-z0-9_]{20,255}$/.test(token) ? token : null;
      } catch {
        return null;
      }
    },
  };
}
