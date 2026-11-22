import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';

import { resolveLinuxDocumentsDir } from '../src/host/archive-workspace.mjs';

afterEach(() => vi.restoreAllMocks());

describe('Linux XDG Documents resolution', () => {
  it('uses a localized redirected Documents directory from user-dirs.dirs', async () => {
    const home = '/synthetic/home';
    const configHome = '/synthetic/config';
    const readFile = vi.spyOn(fs, 'readFile').mockResolvedValue('XDG_DOCUMENTS_DIR="$HOME/Dokumente & Archive"\n');

    await expect(resolveLinuxDocumentsDir(home, { XDG_CONFIG_HOME: configHome })).resolves.toBe('/synthetic/home/Dokumente & Archive');
    expect(readFile).toHaveBeenCalledWith(path.posix.join(configHome, 'user-dirs.dirs'), 'utf8');
  });

  it('expands only a leading $HOME and accepts an absolute configured directory', async () => {
    const readFile = vi.spyOn(fs, 'readFile').mockResolvedValue('XDG_DOCUMENTS_DIR="$HOME"\n');
    await expect(resolveLinuxDocumentsDir('/synthetic/home', {})).resolves.toBe('/synthetic/home');

    readFile.mockResolvedValue('XDG_DOCUMENTS_DIR="/mnt/data/Docs"\n');
    await expect(resolveLinuxDocumentsDir('/synthetic/home', {})).resolves.toBe('/mnt/data/Docs');

    readFile.mockResolvedValue('XDG_DOCUMENTS_DIR="/mnt/\\$HOME-literal"\n');
    await expect(resolveLinuxDocumentsDir('/synthetic/home', {})).resolves.toBe('/mnt/$HOME-literal');

    readFile.mockResolvedValue('XDG_DOCUMENTS_DIR="/mnt/资料/\\$HOME/\\\\folder/\\"quoted\\""\n');
    await expect(resolveLinuxDocumentsDir('/synthetic/home', {})).resolves.toBe('/mnt/资料/$HOME/\\folder/"quoted"');
  });

  it('uses the default config directory when XDG_CONFIG_HOME is relative', async () => {
    const readFile = vi.spyOn(fs, 'readFile').mockResolvedValue('XDG_DOCUMENTS_DIR="/mnt/docs"\n');
    await resolveLinuxDocumentsDir('/synthetic/home', { XDG_CONFIG_HOME: 'relative/config' });
    expect(readFile).toHaveBeenCalledWith('/synthetic/home/.config/user-dirs.dirs', 'utf8');
  });

  it('falls back only when the file or Documents key is absent', async () => {
    const readFile = vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    await expect(resolveLinuxDocumentsDir('/synthetic/home', {})).resolves.toBe('/synthetic/home/Documents');

    readFile.mockResolvedValue('# no Documents key\nXDG_DOWNLOAD_DIR="$HOME/Downloads"\n');
    await expect(resolveLinuxDocumentsDir('/synthetic/home', {})).resolves.toBe('/synthetic/home/Documents');
  });

  it('rejects I/O failures, malformed values, other expansion and command substitution', async () => {
    const readFile = vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(resolveLinuxDocumentsDir('/synthetic/home', {})).rejects.toThrow('archive-documents-folder-unavailable');

    for (const value of ['relative/path', '$OTHER/Documents', '/mnt/$HOME/docs', '$(touch /tmp/x)', '`touch /tmp/x`', '$HOMEsuffix']) {
      readFile.mockResolvedValue(`XDG_DOCUMENTS_DIR="${value}"\n`);
      await expect(resolveLinuxDocumentsDir('/synthetic/home', {}), value).rejects.toThrow('archive-documents-folder-unavailable');
    }
  });
});
