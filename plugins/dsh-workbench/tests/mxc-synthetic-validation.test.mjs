import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  backendFor, checkRuntime, cleanupWorkspace, createWorkspace, inspectSdkRoot, main,
  formatSdkDiagnostic, makeRequest, parseArgs, quoteArgument, rejectSdkOverrides, runWithSdk, validateResult, verifySdkRuntimeIdentity,
} from '../scripts/mxc-synthetic-validation.mjs';

const tempRoots = [];
function createTestTemp(prefix) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tempRoots.push(root);
  return root;
}

function fakeSdkRoot(platform, arch) {
  const root = createTestTemp('mxc-fake-sdk-');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@microsoft/mxc-sdk', version: '1.0.1' }));
  const names = {
    win32: ['mxc_ffi.dll', 'wxc-exec.exe', 'wslcsdk.dll'],
    darwin: ['libmxc_ffi.dylib', 'mxc-exec-mac'],
    linux: ['libmxc_ffi.so', 'lxc-exec', 'unix-test-proxy'],
  }[platform];
  for (const name of names) {
    const file = path.join(root, 'bin', arch, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'synthetic-test-asset');
  }
  fs.mkdirSync(path.join(root, 'dist', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'v1', 'index.js'), "throw new Error('plan imported fake SDK');\n");
  return root;
}

afterEach(() => {
  const tempRoot = fs.realpathSync(os.tmpdir());
  for (const candidate of tempRoots.splice(0)) {
    const root = path.resolve(candidate);
    const relative = path.relative(tempRoot, root);
    const allowedPrefix = ['mxc-fake-sdk-', 'mxc-unowned-', 'mxc-synthetic-other-', 'mxc-synthetic-'].some((prefix) => path.basename(root).startsWith(prefix));
    if (!allowedPrefix || !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || fs.realpathSync(root) !== root) {
      throw new Error(`Refusing test cleanup outside registered temp fixtures: ${root}`);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe('MXC synthetic validation protocol (fake SDK only; not OS acceptance)', () => {
  it.each([
    ['win32', 'x64', 'processcontainer'],
    ['darwin', 'arm64', 'seatbelt'],
    ['linux', 'x64', 'bubblewrap'],
  ])('maps %s/%s to %s', (platform, arch, expected) => {
    const root = fakeSdkRoot(platform, arch);
    expect(inspectSdkRoot(root, platform, arch).backend).toBe(expected);
  });

  it('rejects unsupported platform, architecture, and missing package assets', () => {
    expect(() => backendFor('freebsd', 'x64', 'x')).toThrow('Unsupported platform');
    expect(() => backendFor('linux', 'ia32', 'x')).toThrow('Unsupported architecture');
    const root = fakeSdkRoot('darwin', 'arm64');
    fs.unlinkSync(path.join(root, 'bin', 'arm64', 'mxc-exec-mac'));
    expect(() => inspectSdkRoot(root, 'darwin', 'arm64')).toThrow('SDK assets missing');
  });

  it('rejects Mac x64 when the downloaded package lacks its native assets', () => {
    const root = fakeSdkRoot('darwin', 'arm64');
    expect(() => backendFor('darwin', 'x64', root)).toThrow('SDK assets missing');
  });

  it('checks Node 24+ and the documented Windows nativeIO minimums', () => {
    expect(() => checkRuntime('linux', '22.23.1')).toThrow('requires Node.js >=24');
    expect(() => checkRuntime('win32', '24.20.0')).toThrow('verified 24.21+ or 26.8+');
    expect(() => checkRuntime('win32', '26.7.0')).toThrow('verified 24.21+ or 26.8+');
    expect(() => checkRuntime('win32', '27.0.0')).toThrow('unverified');
    expect(() => checkRuntime('win32', '24.21.0')).not.toThrow();
    expect(() => checkRuntime('win32', '26.8.0')).not.toThrow();
    expect(() => checkRuntime('win32', '24.22.1', 'electron')).toThrow('standalone Node.js');
  });

  it('rejects conflicting CLI modes and quotes Windows paths with spaces without doubling separators', () => {
    expect(() => parseArgs(['--plan', '--run-synthetic', '--sdk-root', 'sdk'])).toThrow('Choose either --plan or --run-synthetic');
    expect(quoteArgument('C:\\Program Files\\Node\\node.exe', 'win32')).toBe('"C:\\Program Files\\Node\\node.exe"');
    expect(quoteArgument('C:\\folder\\', 'win32')).toBe('"C:\\folder\\\\"');
  });

  it('rejects native and executable path overrides without mutating environment', () => {
    expect(() => rejectSdkOverrides({})).not.toThrow();
    expect(() => rejectSdkOverrides({ MXC_FFI_DIR: 'other-native' })).toThrow('MXC_FFI_DIR');
    expect(() => rejectSdkOverrides({ MXC_BIN_DIR: 'other-bin' })).toThrow('MXC_BIN_DIR');
  });

  it('adds fixture-local LOCALAPPDATA while keeping default environment inheritance disabled', () => {
    const root = fakeSdkRoot('win32', 'x64');
    const info = inspectSdkRoot(root, 'win32', 'x64');
    const workspace = createWorkspace('windows-env');
    try {
      const request = makeRequest(info, workspace, 'windows-env', 'C:\\Program Files\\Node\\node.exe');
      expect(request.environment.LOCALAPPDATA).toBe(workspace.outputDir);
      expect(request.inheritDefaultEnvironment).toBe(false);
      expect(Object.keys(request.environment).sort()).toEqual(['LOCALAPPDATA', 'PATH', 'SystemRoot', 'TEMP', 'TMP'].sort());
    } finally {
      cleanupWorkspace(workspace);
    }
  });

  it('refuses cleanup of an unowned path and leaves it intact', () => {
    const root = createTestTemp('mxc-unowned-');
    const marker = path.join(root, 'preserve.txt');
    fs.writeFileSync(marker, 'keep');
    expect(() => cleanupWorkspace({ root })).toThrow('not created by this invocation');
    expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
  });

  it('cleans the invocation root when workspace initialization fails', () => {
    const mkdtemp = fs.mkdtempSync;
    let createdRoot;
    vi.spyOn(fs, 'mkdtempSync').mockImplementation((...args) => {
      createdRoot = mkdtemp(...args);
      return createdRoot;
    });
    const writeFile = fs.writeFileSync;
    const failure = new Error('controlled workspace initialization failure');
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
      if (file === path.join(createdRoot, 'seed.txt')) throw failure;
      return writeFile(file, ...args);
    });

    try {
      expect(() => createWorkspace('setup-failure')).toThrow(failure);
      expect(createdRoot).toBeDefined();
      expect(fs.existsSync(createdRoot)).toBe(false);
    } finally {
      if (createdRoot && fs.existsSync(createdRoot)) tempRoots.push(createdRoot);
    }
  });

  it('keeps the owned root immutable and never removes a different temp directory', () => {
    const workspace = createWorkspace('root-integrity');
    const otherRoot = createTestTemp('mxc-synthetic-other-');
    const marker = path.join(otherRoot, 'preserve.txt');
    fs.writeFileSync(marker, 'keep');
    expect(Object.isFrozen(workspace)).toBe(true);
    expect(() => { workspace.root = otherRoot; }).toThrow();
    cleanupWorkspace(workspace);
    expect(fs.existsSync(workspace.root)).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
  });

  it('defaults to a static plan without loading the fake SDK or creating a sandbox', async () => {
    const root = fakeSdkRoot(process.platform, process.arch === 'ia32' ? 'x64' : process.arch);
    const loaded = path.join(root, 'sdk-loaded');
    fs.writeFileSync(path.join(root, 'dist', 'v1', 'index.js'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(loaded)}, 'loaded');`);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await main(['--sdk-root', root], { platform: process.platform, arch: process.arch === 'ia32' ? 'x64' : process.arch, node: '22.23.1' });
    expect(result).toMatchObject({ mode: 'plan', installExecuted: false, sdkLoaded: false, sandboxCreated: false });
    expect(fs.existsSync(loaded)).toBe(false);
    expect(log).toHaveBeenCalledOnce();
  });

  it('checks the pinned common SDK tree before attempting any SDK module import in run mode', async () => {
    const root = fakeSdkRoot('win32', 'x64');
    const loaded = path.join(root, 'sdk-loaded');
    fs.writeFileSync(path.join(root, 'dist', 'v1', 'index.js'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(loaded)}, 'loaded');`);
    await expect(main(['--run-synthetic', '--sdk-root', root], { platform: 'win32', arch: 'x64', node: '24.22.1' })).rejects.toThrow('package manifest identity mismatch');
    expect(fs.existsSync(loaded)).toBe(false);
  });

  it.each([
    ['package.json', 'MXC SDK package manifest must be a regular file'],
    ['dist', 'MXC SDK dist root must be a directory'],
  ])('rejects a mocked %s symlink before hashing or importing SDK modules', (entry, message) => {
    const root = fakeSdkRoot('win32', 'x64');
    const info = inspectSdkRoot(root, 'win32', 'x64');
    const aliasedPath = path.join(root, entry);
    const lstat = fs.lstatSync.bind(fs);
    const readFile = vi.spyOn(fs, 'readFileSync');
    vi.spyOn(fs, 'lstatSync').mockImplementation((candidate, ...args) => {
      const stat = lstat(candidate, ...args);
      if (path.resolve(candidate) !== aliasedPath) return stat;
      return { isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => true };
    });
    expect(() => verifySdkRuntimeIdentity(info)).toThrow(message);
    expect(readFile).not.toHaveBeenCalledWith(aliasedPath);
  });

  it('builds the fixed deny request and passes the same DACL-disabled wire once to the raw runner', async () => {
    const root = fakeSdkRoot('linux', 'x64');
    const info = inspectSdkRoot(root, 'linux', 'x64');
    let prepareCalls = 0;
    let rawCalls = 0;
    let actualRequest;
    let actualWire;
    let fixture;
    const adapter = {
      prepareContainerRequest(request, options) {
        prepareCalls += 1;
        actualRequest = request;
        fixture = path.dirname(request.filesystem.readonlyPaths[0]);
        expect(options).toEqual({ enabled: false });
        actualWire = { ...request, fallback: { allowDaclMutation: true }, telemetry: { enabled: options.enabled } };
        return actualWire;
      },
      async runOneShotJsonAsync(wire, experimental) {
        rawCalls += 1;
        expect(wire).toBe(actualWire);
        expect(experimental).toBe(false);
        expect(wire.fallback).toEqual({ allowDaclMutation: false });
        expect(wire.telemetry).toEqual({ enabled: false });
        expect(wire).toMatchObject({
          command: actualRequest.command, containment: actualRequest.containment,
          filesystem: actualRequest.filesystem, network: actualRequest.network, ui: actualRequest.ui,
          timeoutMs: actualRequest.timeoutMs, workingDirectory: actualRequest.workingDirectory,
          environment: actualRequest.environment, inheritDefaultEnvironment: false,
          containerName: actualRequest.containerName,
        });
        expect(wire.containment).toEqual({ type: 'bubblewrap' });
        expect(wire.filesystem).toEqual(actualRequest.filesystem);
        expect(wire.filesystem.readonlyPaths).toHaveLength(3);
        expect(wire.filesystem.readwritePaths).toHaveLength(1);
        expect(wire.filesystem.deniedPaths).toHaveLength(1);
        expect(wire.network).toEqual({ egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } });
        expect(wire.ui).toEqual({ disable: true, clipboard: 'none', allowInputInjection: false });
        expect(wire.timeoutMs).toBe(30_000);
        expect(wire.environment).toMatchObject({ PATH: expect.any(String), HOME: expect.any(String), TMPDIR: expect.any(String) });
        const actualNonce = wire.containerName.slice('mxc-synthetic-'.length);
        fs.writeFileSync(path.join(wire.filesystem.readwritePaths[0], 'result.txt'), actualNonce);
        return { exitCode: 0, timedOut: false, warnings: ['fake sdk warning'], stdout: JSON.stringify({ protocol: 'mxc-synthetic-validation/v1', nonce: actualNonce, same: true, outputWritten: true, readonlyWriteBlocked: true, deniedReadBlocked: true, deniedWriteBlocked: true }) };
      },
    };
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await runWithSdk(adapter, info);
    expect(prepareCalls).toBe(1);
    expect(rawCalls).toBe(1);
    expect(actualRequest.filesystem).toEqual(expect.objectContaining({ readonlyPaths: expect.any(Array), readwritePaths: expect.any(Array), deniedPaths: expect.any(Array), clearPolicyOnExit: true }));
    expect(fs.existsSync(fixture)).toBe(false);
    expect(result).toMatchObject({ status: 'synthetic-protocol-checks-pass', network: 'not-tested', cancellation: 'not-tested', backendTier: 'not-tested', isolationProof: false, evidenceClass: 'synthetic-protocol-only' });
    expect(result.sdkWarnings).toEqual(['fake sdk warning']);
    expect(errorLog).toHaveBeenCalledOnce();
  });

  it('rejects bad nonce, missing checks, nonzero exit, timeout, and malformed output', () => {
    const good = { protocol: 'mxc-synthetic-validation/v1', nonce: 'n', same: true, outputWritten: true, readonlyWriteBlocked: true, deniedReadBlocked: true, deniedWriteBlocked: true };
    expect(validateResult({ exitCode: 0, stdout: JSON.stringify(good) }, 'n').nonce).toBe('n');
    expect(() => validateResult({ exitCode: 1, stdout: '' }, 'n')).toThrow('exited with code');
    expect(() => validateResult({ exitCode: 0, timedOut: true, stdout: '' }, 'n')).toThrow('timed out');
    expect(() => validateResult({ exitCode: 0, stdout: '{bad' }, 'n')).toThrow('marker is missing');
    expect(() => validateResult({ exitCode: 0, stdout: JSON.stringify({ ...good, nonce: 'other' }) }, 'n')).toThrow('checks did not all pass');
    expect(() => validateResult({ exitCode: 0, stdout: JSON.stringify({ ...good, deniedReadBlocked: false }) }, 'n')).toThrow('checks did not all pass');
  });

  it('retains bounded raw failure evidence, propagates validation failure, and cleans its temp root', async () => {
    const root = fakeSdkRoot('linux', 'x64');
    const info = inspectSdkRoot(root, 'linux', 'x64');
    let prepareCalls = 0;
    let rawCalls = 0;
    let fixture;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = {
      prepareContainerRequest(request) { prepareCalls += 1; fixture = path.dirname(request.filesystem.readonlyPaths[0]); return { ...request, fallback: {} }; },
      async runOneShotJsonAsync() { rawCalls += 1; return { exitCode: -1073741502, timedOut: false, stdout: '', stderr: 'native init failed', warnings: ['first warning'], outputMetadata: { files: [{ relativePath: 'result.txt', sha256: 'abc' }] } }; },
    };
    await expect(runWithSdk(adapter, info)).rejects.toThrow('exited with code');
    expect(prepareCalls).toBe(1);
    expect(rawCalls).toBe(1);
    expect(fs.existsSync(fixture)).toBe(false);
    const diagnostics = errorLog.mock.calls.map(([line]) => JSON.parse(line));
    expect(diagnostics[0]).toMatchObject({ stage: 'raw-run', result: { exitCode: -1073741502, stderr: { text: 'native init failed' }, warnings: [{ text: 'first warning' }], outputMetadata: { files: [{ relativePath: 'result.txt', sha256: 'abc' }] } } });
    expect(diagnostics[1]).toMatchObject({ stage: 'validate', error: { text: 'MXC synthetic workload exited with code -1073741502' } });
  });

  it('records raw-run exceptions and truncates oversized diagnostic fields without retrying', async () => {
    const root = fakeSdkRoot('linux', 'x64');
    const info = inspectSdkRoot(root, 'linux', 'x64');
    let prepareCalls = 0;
    let rawCalls = 0;
    let fixture;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const adapter = {
      prepareContainerRequest(request) { prepareCalls += 1; fixture = path.dirname(request.filesystem.readonlyPaths[0]); return { ...request, fallback: {} }; },
      async runOneShotJsonAsync() { rawCalls += 1; throw new Error('raw runner synthetic failure'); },
    };
    await expect(runWithSdk(adapter, info)).rejects.toThrow('raw runner synthetic failure');
    expect(prepareCalls).toBe(1);
    expect(rawCalls).toBe(1);
    expect(fs.existsSync(fixture)).toBe(false);
    expect(JSON.parse(errorLog.mock.calls[0][0])).toMatchObject({ stage: 'raw-run', error: { text: 'raw runner synthetic failure' } });
    expect(formatSdkDiagnostic({ stdout: 'x'.repeat(5000), stderr: '', warnings: ['w'.repeat(600)], outputMetadata: { value: 'x'.repeat(5000) } }, 'raw-run').result).toMatchObject({
      stdout: { truncated: true, length: 5000 }, warnings: [{ truncated: true, length: 600 }], outputMetadata: { truncated: true, length: expect.any(Number) },
    });
  });

  it('records prepare-stage failures, propagates them, and still cleans its temp root', async () => {
    const root = fakeSdkRoot('linux', 'x64');
    const info = inspectSdkRoot(root, 'linux', 'x64');
    let fixture;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runWithSdk({ prepareContainerRequest(request) {
      fixture = path.dirname(request.filesystem.readonlyPaths[0]);
      throw new Error('prepare synthetic failure');
    }, runOneShotJsonAsync() { throw new Error('raw run must not be called'); } }, info)).rejects.toThrow('prepare synthetic failure');
    expect(fs.existsSync(fixture)).toBe(false);
    expect(JSON.parse(errorLog.mock.calls[0][0])).toMatchObject({ stage: 'prepare', error: { text: 'prepare synthetic failure' } });
  });
});
