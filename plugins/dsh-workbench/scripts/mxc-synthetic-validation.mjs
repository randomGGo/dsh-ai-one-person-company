import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const SDK_NAME = '@microsoft/mxc-sdk';
const SDK_VERSION = '1.0.1';
const SDK_PACKAGE_JSON_SHA256 = 'd6fa280a01408b6fb5be11c54009233ba8aab69e818614d90f55bb8d11108292';
const TIMEOUT_MS = 30_000;
const SDK_DIST_TREE_SHA256 = '736450d14cd47949182822f50fbdc253624972b2da915850929f8a292512edc5';
const SDK_ASSET_SET_SHA256 = {
  'win32/x64': 'e57b31d30c108f11808accf8b7d6826770821b010d5b3f3e81b9c3c3ab7aea09',
  'win32/arm64': '89499253a4672c2b37b3fbc5fc75695c2b4ac1627ca69d44fd4d874ec4176874',
  'darwin/arm64': 'bd3e72f580e196cfe470de7273a02b315f5bda0ed0bd91a1191e5076e685f0af',
  'linux/x64': 'e3deaca940a24058a2feb5d03a6fd3978c5629650ad6ef6ae172d580cf7c8999',
  'linux/arm64': '8a7c43546dcbc18005fc2361c7330dd358b94f274638207f0314df9e284b9acc',
};
const DIAGNOSTIC_TEXT_LIMIT = 4096;
const DIAGNOSTIC_WARNING_COUNT = 16;
const DIAGNOSTIC_WARNING_TEXT_LIMIT = 512;
const DIAGNOSTIC_METADATA_LIMIT = 4096;

export function backendFor(platform, arch, sdkRoot) {
  if (!['x64', 'arm64'].includes(arch)) throw new Error(`Unsupported architecture: ${arch}`);
  const sdkArch = arch;
  const backends = {
    win32: ['processcontainer', ['mxc_ffi.dll', 'wxc-exec.exe', 'wslcsdk.dll']],
    darwin: ['seatbelt', ['libmxc_ffi.dylib', 'mxc-exec-mac']],
    linux: ['bubblewrap', ['libmxc_ffi.so', 'lxc-exec', 'unix-test-proxy']],
  };
  const selected = backends[platform];
  if (!selected) throw new Error(`Unsupported platform: ${platform}`);
  const binDir = path.join(sdkRoot, 'bin', sdkArch);
  const assets = selected[1].map((name) => path.join(binDir, name));
  const missing = assets.filter((file) => {
    try { return !fs.lstatSync(file).isFile(); } catch { return true; }
  });
  if (missing.length) throw new Error(`SDK assets missing for ${platform}/${arch}: ${missing.map((file) => path.relative(sdkRoot, file)).join(', ')}`);
  if (assets.some((file) => fs.lstatSync(file).isSymbolicLink())) throw new Error('SDK native assets must be regular files, not symlinks');
  return { platform, arch, backend: selected[0], sdkArch, binDir, assets: assets.map((file) => path.relative(sdkRoot, file).replaceAll(path.sep, '/')) };
}

export function checkRuntime(platform, version, runtime = 'node') {
  if (runtime !== 'node') throw new Error('Real synthetic execution requires standalone Node.js, not Electron-as-Node');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error(`Cannot parse Node.js version: ${version}`);
  const [, majorText, minorText] = match;
  const major = Number(majorText);
  const minor = Number(minorText);
  if (major < 24) throw new Error(`MXC SDK 1.0.1 requires Node.js >=24.0.0; found ${version}`);
  if (platform === 'win32' && !((major === 24 && minor >= 21) || (major === 26 && minor >= 8))) {
    throw new Error(`Windows nativeIO support is unverified for Node.js ${version}; use the verified 24.21+ or 26.8+ lines`);
  }
  return true;
}

export function inspectSdkRoot(sdkRoot, platform, arch) {
  const root = fs.realpathSync(sdkRoot);
  const manifestPath = path.join(root, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.name !== SDK_NAME || manifest.version !== SDK_VERSION) {
    throw new Error(`Expected ${SDK_NAME}@${SDK_VERSION}; found ${manifest.name}@${manifest.version}`);
  }
  const backend = backendFor(platform, arch, root);
  return { root, name: manifest.name, version: manifest.version, ...backend };
}

export function rejectSdkOverrides(env = process.env) {
  const overrides = ['MXC_FFI_DIR', 'MXC_BIN_DIR'].filter((key) => env[key]);
  if (overrides.length) throw new Error(`Refusing SDK path override ${overrides.join(', ')}; only the validated package assets are allowed`);
}

export function verifyPackageResolution(root) {
  const require = createRequire(path.join(root, 'dist', 'native-library.js'));
  try {
    const resolved = fs.realpathSync(require.resolve('@microsoft/mxc-sdk/v1'));
    const expected = fs.realpathSync(path.join(root, 'dist', 'v1', 'index.js'));
    if (resolved !== expected) throw new Error(`SDK package resolution escaped --sdk-root: ${resolved}`);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
}

function hashFileSet(root, files) {
  const rows = files.map((file) => {
    const fullPath = path.join(root, ...file.split('/'));
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`SDK file is not a regular file: ${file}`);
    return `${crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex')} ${file}`;
  });
  return crypto.createHash('sha256').update(`${rows.join('\n')}\n`).digest('hex');
}

function listRegularFiles(root, relative = '') {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`SDK dist contains a symlink: ${child}`);
    if (entry.isDirectory()) return listRegularFiles(root, child);
    if (!entry.isFile()) throw new Error(`SDK dist contains a non-file entry: ${child}`);
    return [child];
  }).sort();
}

export function verifySdkRuntimeIdentity(info) {
  const expectedAssets = SDK_ASSET_SET_SHA256[`${info.platform}/${info.arch}`];
  if (!expectedAssets) throw new Error(`No pinned MXC 1.0.1 native asset identity for ${info.platform}/${info.arch}`);
  const manifestPath = path.join(info.root, 'package.json');
  const manifestStat = fs.lstatSync(manifestPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new Error('MXC SDK package manifest must be a regular file, not a symlink');
  const distRoot = path.join(info.root, 'dist');
  const distStat = fs.lstatSync(distRoot);
  if (!distStat.isDirectory() || distStat.isSymbolicLink()) throw new Error('MXC SDK dist root must be a directory, not a symlink');
  const manifestHash = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');
  if (manifestHash !== SDK_PACKAGE_JSON_SHA256) throw new Error('MXC SDK 1.0.1 package manifest identity mismatch');
  const distFiles = listRegularFiles(distRoot);
  const distHash = hashFileSet(distRoot, distFiles);
  if (distHash !== SDK_DIST_TREE_SHA256) throw new Error('MXC SDK 1.0.1 common dist identity mismatch');
  const assetsHash = hashFileSet(info.root, info.assets);
  if (assetsHash !== expectedAssets) throw new Error(`MXC SDK 1.0.1 native asset identity mismatch for ${info.platform}/${info.arch}`);
  return { packageManifestSha256: manifestHash, distFiles: distFiles.length, distSha256: distHash, assetsSha256: assetsHash };
}

export function parseArgs(args) {
  let mode = 'plan';
  let selectedMode;
  let sdkRoot;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--plan' || args[i] === '--run-synthetic') {
      const nextMode = args[i] === '--plan' ? 'plan' : 'run';
      if (selectedMode && selectedMode !== nextMode) throw new Error('Choose either --plan or --run-synthetic, not both');
      selectedMode = nextMode;
      mode = nextMode;
    }
    else if (args[i] === '--sdk-root' && args[i + 1]) sdkRoot = args[++i];
    else throw new Error(`Unknown or incomplete argument: ${args[i]}`);
  }
  if (!sdkRoot) throw new Error('Pass --sdk-root with the root of the downloaded @microsoft/mxc-sdk package');
  return { mode, sdkRoot };
}

export function quoteArgument(value, platform) {
  if (/[\r\n\0"]/.test(value)) throw new Error('Command arguments cannot contain quotes or control characters');
  if (platform !== 'win32') return `'${value.replaceAll("'", "'\\''")}'`;
  let quoted = '"';
  let slashes = 0;
  for (const char of value) {
    if (char === '\\') { slashes += 1; continue; }
    quoted += '\\'.repeat(slashes) + char;
    slashes = 0;
  }
  return `${quoted}${'\\'.repeat(slashes * 2)}"`;
}

export function makeRequest(info, workspace, nonce, nodePath = process.execPath) {
  const env = info.platform === 'win32'
    ? { PATH: `${path.dirname(nodePath)};${path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')}`, SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', LOCALAPPDATA: workspace.outputDir, TEMP: workspace.outputDir, TMP: workspace.outputDir }
    : { PATH: `${path.dirname(nodePath)}:/usr/bin:/bin`, HOME: workspace.outputDir, TMPDIR: workspace.outputDir };
  return {
    command: [nodePath, workspace.scriptPath, workspace.seedPath, workspace.outputPath, workspace.deniedMarkerPath, nonce, workspace.seedMarker].map((value) => quoteArgument(value, info.platform)).join(' '),
    containment: { type: info.backend },
    filesystem: {
      readonlyPaths: [workspace.seedPath, workspace.scriptPath, nodePath],
      readwritePaths: [workspace.outputDir],
      deniedPaths: [workspace.deniedDir],
      clearPolicyOnExit: true,
    },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: true, clipboard: 'none', allowInputInjection: false },
    timeoutMs: TIMEOUT_MS,
    workingDirectory: workspace.outputDir,
    environment: env,
    inheritDefaultEnvironment: false,
    containerName: `mxc-synthetic-${nonce}`,
  };
}

const workload = String.raw`import fs from 'node:fs';
const [seedPath, outputPath, deniedPath, nonce, seedMarker] = process.argv.slice(2);
const same = fs.readFileSync(seedPath, 'utf8') === seedMarker;
fs.writeFileSync(outputPath, nonce);
const outputWritten = fs.readFileSync(outputPath, 'utf8') === nonce;
function denied(action) {
  try { action(); return false; }
  catch (error) { return ['EACCES', 'EPERM', 'EROFS'].includes(error.code); }
}
const readonlyWriteBlocked = denied(() => fs.writeFileSync(seedPath, 'changed'));
const deniedReadBlocked = denied(() => fs.readFileSync(deniedPath, 'utf8'));
const deniedWriteBlocked = denied(() => fs.writeFileSync(deniedPath, 'changed'));
console.log(JSON.stringify({ protocol: 'mxc-synthetic-validation/v1', nonce, same, outputWritten, readonlyWriteBlocked, deniedReadBlocked, deniedWriteBlocked }));`;

const workspaces = new WeakSet();

export function createWorkspace(nonce) {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tempRoot, 'mxc-synthetic-'));
  const seedPath = path.join(root, 'seed.txt');
  const scriptPath = path.join(root, 'workload.mjs');
  const outputDir = path.join(root, 'output');
  const outputPath = path.join(outputDir, 'result.txt');
  const deniedDir = path.join(root, 'denied');
  const deniedMarkerPath = path.join(deniedDir, 'marker.txt');
  const seedMarker = `mxc-seed:${nonce}`;
  const deniedMarker = `mxc-denied:${nonce}`;
  const workspace = Object.freeze({ root, seedPath, scriptPath, outputDir, outputPath, deniedDir, deniedMarkerPath, seedMarker, deniedMarker });
  workspaces.add(workspace);
  try {
    fs.mkdirSync(outputDir);
    fs.mkdirSync(deniedDir);
    fs.writeFileSync(seedPath, seedMarker);
    fs.writeFileSync(deniedMarkerPath, deniedMarker);
    fs.writeFileSync(scriptPath, workload);
    fs.writeFileSync(seedPath, `host-write-check:${nonce}`);
    if (fs.readFileSync(seedPath, 'utf8') !== `host-write-check:${nonce}`) throw new Error('Host seed write/read precondition failed');
    fs.writeFileSync(seedPath, seedMarker);
    fs.writeFileSync(deniedMarkerPath, `host-write-check:${nonce}`);
    if (fs.readFileSync(deniedMarkerPath, 'utf8') !== `host-write-check:${nonce}`) throw new Error('Host denied-marker write/read precondition failed');
    fs.writeFileSync(deniedMarkerPath, deniedMarker);
    fs.writeFileSync(outputPath, nonce);
    if (fs.readFileSync(outputPath, 'utf8') !== nonce) throw new Error('Host output write/read precondition failed');
    fs.unlinkSync(outputPath);
  } catch (error) {
    cleanupWorkspace(workspace);
    throw error;
  }
  return workspace;
}

export function cleanupWorkspace(workspace) {
  if (!workspaces.has(workspace)) throw new Error('Refusing to remove a workspace not created by this invocation');
  const tempRoot = fs.realpathSync(os.tmpdir());
  const root = path.resolve(workspace.root);
  const relative = path.relative(tempRoot, root);
  if (!path.basename(root).startsWith('mxc-synthetic-') || !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || fs.realpathSync(root) !== root) {
    throw new Error('Refusing to remove a workspace outside the owned system-temp fixture');
  }
  workspaces.delete(workspace);
  fs.rmSync(root, { recursive: true, force: true });
}

export function validateResult(result, nonce) {
  if (result?.timedOut) throw new Error('MXC synthetic workload timed out');
  if (result?.exitCode !== 0) throw new Error(`MXC synthetic workload exited with code ${result?.exitCode}`);
  const line = String(result.stdout ?? '').split(/\r?\n/).find((item) => item.startsWith('{"protocol":"mxc-synthetic-validation/v1"'));
  if (!line) throw new Error('MXC synthetic workload result marker is missing');
  let output;
  try { output = JSON.parse(line); } catch { throw new Error('MXC synthetic workload result is invalid JSON'); }
  if (output.nonce !== nonce || !['same', 'outputWritten', 'readonlyWriteBlocked', 'deniedReadBlocked', 'deniedWriteBlocked'].every((key) => output[key] === true)) {
    throw new Error('MXC synthetic workload checks did not all pass');
  }
  return output;
}

function boundedText(value, limit = DIAGNOSTIC_TEXT_LIMIT) {
  const text = typeof value === 'string' ? value : '';
  return text.length <= limit
    ? { text, truncated: false, length: text.length }
    : { text: text.slice(0, limit), truncated: true, length: text.length };
}

function boundedMetadata(value) {
  if (value === undefined) return undefined;
  let serialized;
  try { serialized = JSON.stringify(value); } catch { return { unavailable: true }; }
  if (serialized === undefined) return { unavailable: true };
  if (serialized.length <= DIAGNOSTIC_METADATA_LIMIT) return JSON.parse(serialized);
  return { truncated: true, serializedPrefix: serialized.slice(0, DIAGNOSTIC_METADATA_LIMIT), length: serialized.length };
}

export function formatSdkDiagnostic(result, stage, error) {
  const event = { event: 'mxc-synthetic-sdk-diagnostic', stage };
  if (error) {
    event.error = { ...boundedText(error?.message ?? String(error), 1024) };
    if (typeof error.name === 'string') event.error.name = boundedText(error.name, 128).text;
    if (typeof error.code === 'string' || typeof error.code === 'number') event.error.code = boundedText(String(error.code), 128).text;
  }
  if (result) {
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    event.result = {
      exitCode: result.exitCode,
      timedOut: result.timedOut === true,
      stdout: boundedText(result.stdout),
      stderr: boundedText(result.stderr),
      warnings: warnings.slice(0, DIAGNOSTIC_WARNING_COUNT).map((warning) => boundedText(typeof warning === 'string' ? warning : JSON.stringify(warning), DIAGNOSTIC_WARNING_TEXT_LIMIT)),
      warningsTruncated: warnings.length > DIAGNOSTIC_WARNING_COUNT,
      outputMetadata: boundedMetadata(result.outputMetadata),
    };
  }
  return event;
}

export async function runWithSdk(adapter, info) {
  const nonce = crypto.randomUUID();
  const workspace = createWorkspace(nonce);
  let stage = 'request';
  let result;
  try {
    const request = makeRequest(info, workspace, nonce);
    stage = 'prepare';
    if (typeof adapter?.prepareContainerRequest !== 'function' || typeof adapter?.runOneShotJsonAsync !== 'function') {
      throw new Error('SDK 1.0.1 raw run bindings are unavailable');
    }
    const wire = adapter.prepareContainerRequest(request, { enabled: false });
    wire.fallback = { ...(wire.fallback ?? {}), allowDaclMutation: false };
    stage = 'raw-run';
    result = await adapter.runOneShotJsonAsync(wire, false);
    console.error(JSON.stringify(formatSdkDiagnostic(result, 'raw-run')));
    stage = 'validate';
    const checks = validateResult(result, nonce);
    stage = 'parent-readback';
    if (fs.readFileSync(workspace.seedPath, 'utf8') !== workspace.seedMarker) throw new Error('Parent readback found the readonly seed changed');
    if (fs.readFileSync(workspace.deniedMarkerPath, 'utf8') !== workspace.deniedMarker) throw new Error('Parent readback found the denied marker changed');
    if (fs.readFileSync(workspace.outputPath, 'utf8') !== nonce) throw new Error('Parent readback did not find the nonce output');
    return {
      status: 'synthetic-protocol-checks-pass', nonce, backend: info.backend,
      checks, exitCode: result.exitCode, timedOut: result.timedOut === true,
      sdkWarnings: result.warnings ?? [],
      network: 'not-tested', cancellation: 'not-tested', backendTier: 'not-tested',
      isolationProof: false, evidenceClass: 'synthetic-protocol-only',
    };
  } catch (error) {
    console.error(JSON.stringify(formatSdkDiagnostic(result, stage, error)));
    throw error;
  } finally {
    try { cleanupWorkspace(workspace); }
    catch (error) {
      console.error(JSON.stringify(formatSdkDiagnostic(undefined, 'cleanup', error)));
      throw error;
    }
  }
}

function missingDependencies(root, manifest) {
  const required = Object.keys(manifest.dependencies ?? {});
  return required.filter((name) => {
    const packageFile = path.join(root, 'node_modules', ...name.split('/'), 'package.json');
    try { return !fs.lstatSync(packageFile).isFile(); } catch { return true; }
  });
}

export async function main(args = process.argv.slice(2), host = { platform: process.platform, arch: process.arch, node: process.versions.node }) {
  const { mode, sdkRoot } = parseArgs(args);
  const info = inspectSdkRoot(sdkRoot, host.platform, host.arch);
  const missing = missingDependencies(info.root, JSON.parse(fs.readFileSync(path.join(info.root, 'package.json'), 'utf8')));
  const plan = { mode, sdk: `${info.name}@${info.version}`, platform: info.platform, arch: info.arch, backend: info.backend, assets: info.assets, runtimeRequired: 'Node >=24; Windows Node 24.21+ or 26.8+', missingDependencies: missing, installExecuted: false, sdkLoaded: false, sandboxCreated: false };
  if (mode === 'plan') { console.log(JSON.stringify(plan, null, 2)); return plan; }
  checkRuntime(host.platform, host.node, process.versions.electron ? 'electron' : 'node');
  rejectSdkOverrides();
  if (missing.length) throw new Error(`SDK dependencies are not installed under --sdk-root/node_modules: ${missing.join(', ')}`);
  verifyPackageResolution(info.root);
  const sdkIdentity = verifySdkRuntimeIdentity(info);
  const containerModule = await import(pathToFileURL(path.join(info.root, 'dist', 'v1', 'container.js')).href);
  const runModule = await import(pathToFileURL(path.join(info.root, 'dist', 'bindings', 'run.js')).href);
  const result = await runWithSdk({
    prepareContainerRequest: containerModule.prepareContainerRequest,
    runOneShotJsonAsync: runModule.runOneShotJsonAsync,
  }, info);
  console.log(JSON.stringify({ ...plan, ...result, sdkIdentity, sdkLoaded: true, sandboxCreated: true }, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`mxc-synthetic-validation: ${error.message}`); process.exitCode = 1; });
}
