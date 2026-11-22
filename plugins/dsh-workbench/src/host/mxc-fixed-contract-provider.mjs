import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const MXC_FIXED_PACKAGE_VERSION = '1.0.1';
export const MXC_FIXED_PACKAGE_TREE_SHA256 = 'df17aa5040bb7300f9c52222ea4a184e2c64966a453cf8c6892cf94b1d51bf46';
export const MXC_FIXED_KOFFI_TREE_SHA256 = '66025019c864010991e8a64e6195eebac342e5e56e25e50fece425383ca0d174';
export const MXC_FIXED_SEMVER_TREE_SHA256 = '5cd42af1d3be929a5b20e8eba64a8312ee11614004d7a268923e94c591d755ee';
export const MXC_FIXED_KOFFI_NATIVE_TREE_SHA256 = '1654d778b6cf10a19beb486c2a57502e5d37207551a9799644d3ad56d33e5b36';
export const MXC_FIXED_NATIVE_BINARY_SHA256 = 'bd45522f06dc9cc8001dcd5d7320bc2bf303fb08a39bf10f3404bd9a8001812c';
export const MXC_HOST_VALIDATION_FILE = 'os-host-validation.json';
export const MXC_HOST_VALIDATION_EVIDENCE_FILE = 'os-host-validation-evidence.json';

const RAW_MODULES = Object.freeze({
  probe: 'dist/bindings/probe.js',
  streaming: 'dist/bindings/streaming.js',
});
const HOST_VALIDATION_SCHEMA = 'dsh-os-host-validation/v1';
const REQUIRED_CASES = Object.freeze([
  'explicit-dacl-fallback-denied',
  'approved-project-path-access',
  'unapproved-path-denied',
  'network-egress-denied',
  'desktop-ui-input-disabled',
  'cancel-kills-owned-process-tree',
]);

function validValidationCases(cases, logs) {
  return Array.isArray(cases) && REQUIRED_CASES.every((item) => cases.includes(item))
    && Array.isArray(logs) && REQUIRED_CASES.every((item) => logs.filter((log) => log?.case === item
      && typeof log.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(log.sha256)
      && (typeof log.file === 'string' || typeof log.path === 'string')).length === 1);
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function assertFixedWireRequest(request) {
  const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
  const denied = (rule) => rule && rule.default === 'deny';
  if (!exactKeys(request, ['version', 'containerId', 'containment', 'fallback', 'process', 'filesystem', 'network', 'lifecycle', 'processContainer', 'ui', 'telemetry'])
    || !exactKeys(request.fallback, ['allowDaclMutation'])
    || !exactKeys(request.process, ['commandLine', 'cwd', 'env', 'inheritDefaultEnv', 'timeout'])
    || !exactKeys(request.filesystem, ['readonlyPaths', 'readwritePaths', 'deniedPaths'])
    || !exactKeys(request.network, ['egress', 'ingress'])
    || !exactKeys(request.network.egress, ['default'])
    || !exactKeys(request.network.ingress, ['default', 'hostLoopback'])
    || !exactKeys(request.lifecycle, ['destroyOnExit', 'preservePolicy'])
    || !exactKeys(request.processContainer, ['capabilities', 'leastPrivilege', 'ui'])
    || !exactKeys(request.processContainer.ui, ['isolation', 'desktopSystemControl', 'systemSettings', 'ime'])
    || !exactKeys(request.ui, ['disable', 'clipboard', 'injection'])
    || !exactKeys(request.telemetry, ['enabled'])
    || request.version !== '1.0.0' || request.containment !== 'processcontainer'
    || typeof request.containerId !== 'string' || !request.containerId
    || request.fallback?.allowDaclMutation !== false || request.telemetry?.enabled !== false
    || request.process?.inheritDefaultEnv !== false || !Number.isSafeInteger(request.process?.timeout) || request.process.timeout <= 0
    || !Array.isArray(request.process?.env) || request.process.env.some((item) => typeof item !== 'string' || !item.includes('='))
    || !Array.isArray(request.filesystem?.readonlyPaths) || !Array.isArray(request.filesystem?.readwritePaths)
    || !Array.isArray(request.filesystem?.deniedPaths)
    || !denied(request.network?.egress) || !denied(request.network?.ingress) || request.network.ingress.hostLoopback !== 'deny'
    || request.lifecycle?.destroyOnExit !== true || request.lifecycle?.preservePolicy !== false
    || request.processContainer?.leastPrivilege !== true || !Array.isArray(request.processContainer?.capabilities)
    || request.processContainer.capabilities.length !== 0
    || request.processContainer?.ui?.isolation !== 'container'
    || request.processContainer.ui.desktopSystemControl !== false
    || request.processContainer.ui.systemSettings !== 'none' || request.processContainer.ui.ime !== false
    || request.ui?.disable !== true || request.ui?.clipboard !== 'none' || request.ui?.injection !== false) {
    throw new Error('mxc-wire-policy-invalid');
  }
}

function supportedNativeStdioNode(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version ?? '');
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return (major === 24 && (minor > 21 || (minor === 21 && patch >= 0))) || (major === 26 && (minor > 8 || (minor === 8 && patch >= 0))) || major > 26;
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

export function toMxcOneShotRequest(request) {
  if (!request || typeof request.command !== 'string' || !Array.isArray(request.filesystem?.readonlyPaths)
    || !Array.isArray(request.filesystem?.readwritePaths) || !Number.isSafeInteger(request.timeoutMs)
    || request.timeoutMs <= 0 || !request.workingDirectory || !request.environment || typeof request.environment !== 'object') {
    throw new Error('mxc-wire-request-invalid');
  }
  return freezeDeep({
    version: '1.0.0',
    containerId: request.containerName,
    containment: 'processcontainer',
    fallback: { allowDaclMutation: false },
    process: {
      commandLine: request.command,
      cwd: request.workingDirectory,
      env: Object.entries(request.environment).map(([key, value]) => `${key}=${value}`),
      inheritDefaultEnv: false,
      timeout: request.timeoutMs,
    },
    filesystem: {
      readonlyPaths: [...request.filesystem.readonlyPaths],
      readwritePaths: [...request.filesystem.readwritePaths],
      deniedPaths: [...(request.filesystem.deniedPaths ?? [])],
    },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    lifecycle: { destroyOnExit: true, preservePolicy: false },
    processContainer: {
      capabilities: [],
      leastPrivilege: true,
      ui: { isolation: 'container', desktopSystemControl: false, systemSettings: 'none', ime: false },
    },
    ui: { disable: true, clipboard: 'none', injection: false },
    telemetry: { enabled: false },
  });
}

export function validateMxcRequestProbe(output) {
  const tiers = new Set(['base-container', 'appcontainer-bfs']);
  const boolKeys = ['baseContainerApiPresent', 'nativeCaptureAvailable', 'guardedCaptureAvailable', 'bfscfgPresent',
    'bfsCompiledIn', 'baseContainerSupportsDenyPaths', 'baseContainerSupportsEnumeratePaths',
    'baseContainerSupportsIngressHostLoopbackAllow', 'baseContainerSupportsIdentitylessLoopbackProxy',
    'isolationSessionAvailable', 'hyperlightAvailable'];
  const uiKeys = ['canBlockClipboardRead', 'canBlockClipboardWrite', 'canBlockInputInjection',
    'canBlockInputMethodChanges', 'canBlockExternalUiObjects', 'canBlockGlobalUiNamespace', 'canBlockDesktopSwitching',
    'canBlockLogoffOrShutdown', 'canBlockSystemParameterChanges', 'canBlockDisplaySettingsChanges'];
  if (!output || !tiers.has(output.tier) || output.needsDaclAugmentation !== false || output.error !== undefined
    || !Array.isArray(output.warnings) || output.warnings.some((item) => typeof item !== 'string')
    || !output.probes || boolKeys.some((key) => typeof output.probes[key] !== 'boolean')
    || !output.probes.uiCapabilities || uiKeys.some((key) => typeof output.probes.uiCapabilities[key] !== 'boolean')
    || !output.probes.uiCapabilities.canBlockClipboardRead || !output.probes.uiCapabilities.canBlockClipboardWrite
    || !output.probes.uiCapabilities.canBlockInputInjection) throw new Error('mxc-request-probe-unverified');
  return Object.freeze({ tier: output.tier, needsDaclAugmentation: false, warnings: [...output.warnings], probes: output.probes });
}

async function treeDigest(root, { excludeNodeModules = false } = {}) {
  const files = [];
  const visit = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('mxc-sdk-package-link-unsupported');
      if (excludeNodeModules && dir === root && entry.isDirectory() && entry.name === 'node_modules') continue;
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile()) files.push(absolute);
      else throw new Error('mxc-sdk-package-entry-unsupported');
    }
  };
  await visit(root);
  files.sort((a, b) => {
    const left = path.relative(root, a).split(path.sep).join('/');
    const right = path.relative(root, b).split(path.sep).join('/');
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const hash = createHash('sha256');
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    hash.update(relative).update('\0').update(digest(await fs.readFile(file))).update('\n');
  }
  return hash.digest('hex');
}

async function resolvePackageRoot(runtimeDir) {
  if (typeof runtimeDir !== 'string' || !path.isAbsolute(runtimeDir)) throw new Error('mxc-sdk-runtime-anchor-unavailable');
  const anchor = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  const require = createRequire(anchor);
  const packageJsonPath = require.resolve('@microsoft/mxc-sdk/package.json');
  const packageRoot = path.dirname(packageJsonPath);
  const manifest = JSON.parse(await fs.readFile(packageJsonPath, 'utf8'));
  if (manifest.name !== '@microsoft/mxc-sdk' || manifest.version !== MXC_FIXED_PACKAGE_VERSION) {
    throw new Error('mxc-sdk-package-version-mismatch');
  }
  const sdkRequire = createRequire(packageJsonPath);
  const koffiEntry = sdkRequire.resolve('koffi');
  const koffiRoot = path.dirname(koffiEntry);
  const koffiPackage = path.join(koffiRoot, 'package.json');
  const semverEntry = sdkRequire.resolve('semver');
  const semverPackage = path.join(path.dirname(semverEntry), 'package.json');
  const koffiNativeRoot = path.resolve(koffiRoot, 'src', 'koffi', '..', '..', '..', '@koromix', 'koffi-win32-x64');
  const koffiNativePackage = path.join(koffiNativeRoot, 'package.json');
  return { packageRoot, packageJsonPath, koffiPackage, koffiRoot, semverPackage, koffiNativePackage, koffiNativeRoot };
}

function hostFingerprint({ platform, arch, version, release, hostname, username, runtimePath, runtimeVersion, runtimeBinarySha256 }) {
  return digest(JSON.stringify([platform, arch, version, release, hostname, username, runtimePath, runtimeVersion, runtimeBinarySha256]));
}

async function currentHostFacts() {
  const runtimePath = await fs.realpath(process.execPath);
  return {
    platform: process.platform, arch: process.arch, version: os.version(), release: os.release(),
    hostname: os.hostname(), username: os.userInfo().username, runtimePath,
    runtimeVersion: process.versions.node, runtimeBinarySha256: digest(await fs.readFile(runtimePath)),
  };
}

function validateHostRecord(record, expected) {
  const expiresAt = record?.expiresAt;
  if (!record || record.schema !== HOST_VALIDATION_SCHEMA || record.status !== 'passed'
    || record.hostFingerprint !== expected.hostFingerprint || record.hostPlatform !== 'win32'
    || record.hostArchitecture !== 'x64' || record.hostOsVersion !== expected.hostOsVersion
    || record.hostOsRelease !== expected.hostOsRelease || record.runtimeVersion !== expected.runtimeVersion
    || record.runtimePath !== expected.runtimePath || record.runtimeBinarySha256 !== expected.runtimeBinarySha256
    || record.sdkTreeSha256 !== MXC_FIXED_PACKAGE_TREE_SHA256
    || record.koffiTreeSha256 !== MXC_FIXED_KOFFI_TREE_SHA256
    || record.semverTreeSha256 !== MXC_FIXED_SEMVER_TREE_SHA256
    || record.koffiNativeTreeSha256 !== MXC_FIXED_KOFFI_NATIVE_TREE_SHA256
    || record.runnerPolicySignature !== expected.runnerPolicySignature
    || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()
    || !Number.isSafeInteger(record.validatedAt) || record.validatedAt > Date.now() || expiresAt <= record.validatedAt
    || !Array.isArray(record.verifiedCapabilities) || !record.verifiedCapabilities.includes('project_files')
    || !record.verifiedCapabilities.includes('terminal')
    || !record.verifiedCapabilities.includes('network')
    || !validValidationCases(record.validationCases, record.validationLogs)
    || typeof record.validationEvidenceSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(record.validationEvidenceSha256)) {
    throw new Error('mxc-host-validation-record-unavailable');
  }
  return Object.freeze({ ...record });
}

export async function readMxcHostValidationRecord({ stateDir, hostFacts, runnerPolicySignature } = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw new Error('mxc-host-state-dir-unavailable');
  if (path.resolve(await fs.realpath(stateDir)) !== path.resolve(stateDir)) throw new Error('mxc-host-state-dir-reparse-point');
  const recordPath = path.join(stateDir, MXC_HOST_VALIDATION_FILE);
  let record;
  try {
    if ((await fs.lstat(recordPath)).isSymbolicLink()) throw new Error('mxc-host-validation-record-reparse-point');
    record = JSON.parse(await fs.readFile(recordPath, 'utf8'));
  }
  catch { throw new Error('mxc-host-validation-record-unavailable'); }
  let validationEvidence;
  try {
    const evidenceBytes = await fs.readFile(path.join(stateDir, MXC_HOST_VALIDATION_EVIDENCE_FILE));
    if (digest(evidenceBytes) !== record.validationEvidenceSha256) throw new Error('mxc-host-validation-evidence-mismatch');
    validationEvidence = JSON.parse(evidenceBytes.toString('utf8'));
  } catch { throw new Error('mxc-host-validation-evidence-unavailable'); }
  const facts = hostFacts ?? await currentHostFacts();
  const expected = {
    hostFingerprint: hostFingerprint(facts),
    hostOsVersion: facts.version,
    hostOsRelease: facts.release,
    runtimeVersion: facts.runtimeVersion,
    runtimePath: facts.runtimePath,
    runtimeBinarySha256: facts.runtimeBinarySha256,
    runnerPolicySignature,
  };
  const validated = validateHostRecord(record, expected);
  if (validationEvidence?.status !== 'passed'
    || JSON.stringify(validationEvidence?.validationCases) !== JSON.stringify(record.validationCases)
    || JSON.stringify(validationEvidence?.verifiedCapabilities) !== JSON.stringify(record.verifiedCapabilities)
    || validationEvidence?.hostFingerprint !== record.hostFingerprint
    || validationEvidence?.runnerPolicySignature !== record.runnerPolicySignature
    || validationEvidence?.sdkTreeSha256 !== record.sdkTreeSha256
    || validationEvidence?.koffiTreeSha256 !== record.koffiTreeSha256
    || validationEvidence?.semverTreeSha256 !== record.semverTreeSha256
    || validationEvidence?.koffiNativeTreeSha256 !== record.koffiNativeTreeSha256
    || validationEvidence?.hostOsRelease !== record.hostOsRelease
    || validationEvidence?.runtimeVersion !== record.runtimeVersion
    || validationEvidence?.runtimePath !== record.runtimePath
    || validationEvidence?.runtimeBinarySha256 !== record.runtimeBinarySha256
    || validationEvidence?.expiresAt !== record.expiresAt
    || !Array.isArray(validationEvidence?.validationLogs)
    || validationEvidence.validationLogs.length !== record.validationLogs.length
    || validationEvidence.validationLogs.some((log, index) => log.case !== record.validationLogs[index]?.case
      || log.sha256 !== record.validationLogs[index]?.sha256)) {
    throw new Error('mxc-host-validation-evidence-mismatch');
  }
  for (const log of record.validationLogs ?? []) {
    if (typeof log.file !== 'string' || path.basename(log.file) !== log.file) throw new Error('mxc-host-validation-log-mismatch');
    const bytes = await fs.readFile(path.join(stateDir, log.file));
    if (digest(bytes) !== log.sha256) throw new Error('mxc-host-validation-log-mismatch');
  }
  return validated;
}

export async function installMxcHostValidationRecord({ stateDir, validationEvidencePath, hostFacts,
  runtimeDir, runnerPolicySignature, resolvePackageRootForTest = null } = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)
    || typeof validationEvidencePath !== 'string' || !path.isAbsolute(validationEvidencePath)) throw new Error('mxc-host-validation-install-invalid');
  const evidenceBytes = await fs.readFile(validationEvidencePath);
  const evidence = JSON.parse(evidenceBytes.toString('utf8'));
  const facts = hostFacts ?? await currentHostFacts();
  const packageRoot = resolvePackageRootForTest
    ? await resolvePackageRootForTest() : await resolvePackageRoot(runtimeDir);
  const actualAssets = await verifyAssets(packageRoot);
  if (evidence.schema !== HOST_VALIDATION_SCHEMA || evidence.status !== 'passed'
    || evidence.hostFingerprint !== hostFingerprint(facts)
    || evidence.hostPlatform !== facts.platform || evidence.hostArchitecture !== facts.arch
    || evidence.hostOsVersion !== facts.version || evidence.hostOsRelease !== facts.release
    || evidence.runtimeVersion !== facts.runtimeVersion || evidence.runtimePath !== facts.runtimePath
    || evidence.runtimeBinarySha256 !== facts.runtimeBinarySha256
    || evidence.minimumOsVersion !== 'unknown' || evidence.minimumVersionVerified !== false
    || evidence.runnerPolicySignature !== runnerPolicySignature
    || evidence.sdkTreeSha256 !== actualAssets.sdkTreeSha256
    || evidence.koffiTreeSha256 !== actualAssets.koffiTreeSha256
    || evidence.semverTreeSha256 !== actualAssets.semverTreeSha256
    || evidence.koffiNativeTreeSha256 !== actualAssets.koffiNativeTreeSha256
    || !validValidationCases(evidence.validationCases, evidence.validationLogs)
    || !Number.isSafeInteger(evidence.validatedAt) || evidence.validatedAt > Date.now()
    || !Number.isSafeInteger(evidence.expiresAt) || evidence.expiresAt <= Date.now()
    || evidence.expiresAt <= evidence.validatedAt) {
    throw new Error('mxc-host-validation-evidence-binding-invalid');
  }
  for (const item of evidence.validationLogs ?? []) {
    if (typeof item?.path !== 'string' || !path.isAbsolute(item.path)
      || typeof item.sha256 !== 'string' || digest(await fs.readFile(item.path)) !== item.sha256) throw new Error('mxc-host-validation-log-mismatch');
  }
  await fs.mkdir(stateDir, { recursive: true });
  const recordIdForInstall = randomUUID();
  const copiedLogs = [];
  for (const [index, item] of (evidence.validationLogs ?? []).entries()) {
    const bytes = await fs.readFile(item.path);
    if (digest(bytes) !== item.sha256) throw new Error('mxc-host-validation-log-changed');
    const file = `os-host-validation-${recordIdForInstall}-${index}.log`;
    await fs.writeFile(path.join(stateDir, file), bytes, { flag: 'wx' });
    copiedLogs.push({ file, case: item.case, sha256: item.sha256 });
  }
  const record = validateHostRecord({ ...evidence, validationLogs: copiedLogs,
    validationEvidenceSha256: digest(evidenceBytes), recordId: recordIdForInstall }, {
    hostFingerprint: hostFingerprint(facts), hostOsVersion: facts.version, hostOsRelease: facts.release,
    runtimeVersion: facts.runtimeVersion, runtimePath: facts.runtimePath,
    runtimeBinarySha256: facts.runtimeBinarySha256, runnerPolicySignature,
  });
  const target = path.join(stateDir, MXC_HOST_VALIDATION_FILE);
  const evidenceTarget = path.join(stateDir, MXC_HOST_VALIDATION_EVIDENCE_FILE);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const evidenceTemporary = `${evidenceTarget}.${randomUUID()}.tmp`;
  await fs.writeFile(evidenceTemporary, evidenceBytes, { flag: 'wx' });
  await fs.writeFile(temporary, `${JSON.stringify(record)}\n`, { flag: 'wx' });
  await fs.rename(evidenceTemporary, evidenceTarget);
  await fs.rename(temporary, target);
  return record;
}

export function createMxcFixedContractProvider({ runtimeDir, importModule = (url) => import(url),
  resolvePackageRootForTest = null, assertLoadedNativeForTest = null, environment = process.env, stateDir = null, runnerPolicySignature = null,
  runtime = { platform: process.platform, arch: process.arch, version: process.versions.node }, getHostFacts = currentHostFacts } = {}) {
  let packageRootPromise = null;
  let bindingsPromise = null;
  const probedWires = new WeakMap();
  const assertFixedRuntime = () => {
    if (runtime.platform !== 'win32' || runtime.arch !== 'x64' || !supportedNativeStdioNode(runtime.version)) {
      throw new Error('mxc-fixed-contract-runtime-unsupported');
    }
    if (['MXC_FFI_DIR', 'MXC_BIN_DIR'].some((key) => Boolean(environment[key]))) {
      throw new Error('mxc-sdk-binary-override-unsupported');
    }
  };
  const load = async () => {
    assertFixedRuntime();
    packageRootPromise ??= resolvePackageRootForTest
      ? Promise.resolve(resolvePackageRootForTest()) : resolvePackageRoot(runtimeDir);
    const resolved = await packageRootPromise;
    const assetDigests = await verifyAssets(resolved);
    const root = resolved.packageRoot;
    bindingsPromise ??= Promise.all(Object.entries(RAW_MODULES).map(async ([name, relative]) => {
      const file = path.join(root, relative);
      return [name, await importModule(pathToFileURL(file).href)];
    })).then((entries) => Object.fromEntries(entries));
    const bindings = await bindingsPromise;
    const expectedNative = path.resolve(resolved.koffiNativeRoot, 'win32_x64', 'koffi.node');
    const require = createRequire(resolved.koffiPackage);
    const loadedNative = Object.keys(require.cache ?? {}).filter((file) => path.basename(file).toLowerCase() === 'koffi.node');
    const nativeLoaded = typeof assertLoadedNativeForTest === 'function'
      ? assertLoadedNativeForTest(expectedNative, loadedNative)
      : Boolean(require.cache?.[expectedNative]);
    if (!nativeLoaded) throw new Error('mxc-koffi-pinned-native-not-loaded');
    return bindings;
  };
  const readValidationRecord = async () => {
    assertFixedRuntime();
    const record = await readMxcHostValidationRecord({ stateDir, hostFacts: await getHostFacts(), runnerPolicySignature });
    packageRootPromise ??= resolvePackageRootForTest
      ? Promise.resolve(resolvePackageRootForTest()) : resolvePackageRoot(runtimeDir);
    const actual = await verifyAssets(await packageRootPromise);
    if (record.sdkTreeSha256 !== actual.sdkTreeSha256 || record.koffiTreeSha256 !== actual.koffiTreeSha256
      || record.semverTreeSha256 !== actual.semverTreeSha256 || record.koffiNativeTreeSha256 !== actual.koffiNativeTreeSha256) {
      throw new Error('mxc-host-validation-assets-changed');
    }
    return record;
  };
    return Object.freeze({
    getHostValidationRecord: readValidationRecord,
    async probe(request, { expectedRecordId, beforeProbe, assertBeforeProbe } = {}) {
      assertFixedWireRequest(request);
      if (!request || !Object.isFrozen(request)) throw new Error('mxc-wire-request-not-sealed');
      const serialized = JSON.stringify(request);
      const requestDigest = digest(serialized);
      const firstRecord = await readValidationRecord();
      if (expectedRecordId && firstRecord.recordId !== expectedRecordId) throw new Error('mxc-host-validation-record-changed');
      const bindings = await load();
      if (typeof bindings.probe?.readProbeJson !== 'function') throw new Error('mxc-raw-probe-unavailable');
      if (typeof beforeProbe === 'function') await beforeProbe();
      const currentRecord = await readValidationRecord();
      if (currentRecord.recordId !== firstRecord.recordId || digest(JSON.stringify(request)) !== requestDigest) throw new Error('mxc-host-validation-record-changed');
      assertFixedRuntime();
      if (typeof assertBeforeProbe === 'function') assertBeforeProbe();
      if (digest(JSON.stringify(request)) !== requestDigest) throw new Error('mxc-wire-request-changed-before-probe');
      if (currentRecord.expiresAt <= Date.now()) throw new Error('mxc-host-validation-record-unavailable');
      const result = validateMxcRequestProbe(JSON.parse(bindings.probe.readProbeJson(serialized)));
      probedWires.set(request, { serialized, requestDigest, recordId: currentRecord.recordId });
      return result;
    },
    async spawn(request, { beforeSpawn, assertBeforeSpawn, expectedRecordId } = {}) {
      assertFixedWireRequest(request);
      const wire = request && probedWires.get(request);
      if (!wire || !Object.isFrozen(request) || wire.recordId !== expectedRecordId
        || digest(JSON.stringify(request)) !== wire.requestDigest) throw new Error('mxc-wire-request-not-probed');
      const firstRecord = await readValidationRecord();
      if (firstRecord.recordId !== expectedRecordId) throw new Error('mxc-host-validation-record-changed');
      const bindings = await load();
      if (typeof beforeSpawn === 'function') await beforeSpawn();
      const currentRecord = await readValidationRecord();
      if (currentRecord.recordId !== firstRecord.recordId || digest(JSON.stringify(request)) !== wire.requestDigest) throw new Error('mxc-host-validation-record-changed');
      assertFixedRuntime();
      if (typeof bindings.streaming?.spawnBindingSandboxProcess !== 'function') throw new Error('mxc-raw-spawn-unavailable');
      if (typeof assertBeforeSpawn === 'function') assertBeforeSpawn();
      if (digest(JSON.stringify(request)) !== wire.requestDigest) throw new Error('mxc-wire-request-changed-before-spawn');
      if (currentRecord.expiresAt <= Date.now()) throw new Error('mxc-host-validation-record-unavailable');
      return bindings.streaming.spawnBindingSandboxProcess(JSON.parse(wire.serialized), false);
    },
    async assertPackage() {
      assertFixedRuntime();
      packageRootPromise ??= resolvePackageRootForTest
        ? Promise.resolve(resolvePackageRootForTest()) : resolvePackageRoot(runtimeDir);
      return verifyAssets(await packageRootPromise);
    },
    async assertProtectedStateScopeSafe(paths) {
      if (!Array.isArray(paths) || !stateDir || !path.isAbsolute(stateDir)) throw new Error('mxc-host-state-dir-unavailable');
      const protectedRoot = path.resolve(await fs.realpath(stateDir));
      for (const value of paths) {
        if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('mxc-host-validation-scope-invalid');
        const candidate = path.resolve(await fs.realpath(value));
        const protectedToCandidate = path.relative(candidate, protectedRoot);
        const candidateToProtected = path.relative(protectedRoot, candidate);
        if ((!protectedToCandidate || protectedToCandidate === '' || protectedToCandidate !== '..'
          && !protectedToCandidate.startsWith(`..${path.sep}`) && !path.isAbsolute(protectedToCandidate))
          || (!candidateToProtected || candidateToProtected === '' || candidateToProtected !== '..'
            && !candidateToProtected.startsWith(`..${path.sep}`) && !path.isAbsolute(candidateToProtected))) {
          throw new Error('mxc-host-validation-store-write-overlap');
        }
      }
      return true;
    },
  });
}

async function verifyAssets(resolved) {
  const packageRoot = resolved.packageRoot;
  const sdkManifest = JSON.parse(await fs.readFile(resolved.packageJsonPath, 'utf8'));
  const koffiManifest = JSON.parse(await fs.readFile(resolved.koffiPackage, 'utf8'));
  const semverManifest = JSON.parse(await fs.readFile(resolved.semverPackage, 'utf8'));
  const nativeManifest = JSON.parse(await fs.readFile(resolved.koffiNativePackage, 'utf8'));
  if (sdkManifest.version !== '1.0.1' || koffiManifest.version !== '3.2.1'
    || semverManifest.version !== '7.7.4' || nativeManifest.version !== '3.2.1') throw new Error('mxc-sdk-transitive-version-mismatch');
  const actual = {
    sdkTreeSha256: await treeDigest(packageRoot, { excludeNodeModules: true }),
    koffiTreeSha256: await treeDigest(path.dirname(resolved.koffiPackage), { excludeNodeModules: true }),
    semverTreeSha256: await treeDigest(path.dirname(resolved.semverPackage), { excludeNodeModules: true }),
    koffiNativeTreeSha256: await treeDigest(resolved.koffiNativeRoot, { excludeNodeModules: true }),
  };
  if (actual.sdkTreeSha256 !== MXC_FIXED_PACKAGE_TREE_SHA256
    || actual.koffiTreeSha256 !== MXC_FIXED_KOFFI_TREE_SHA256
    || actual.semverTreeSha256 !== MXC_FIXED_SEMVER_TREE_SHA256
    || actual.koffiNativeTreeSha256 !== MXC_FIXED_KOFFI_NATIVE_TREE_SHA256) {
    throw new Error('mxc-sdk-package-bytes-mismatch');
  }
  const ffi = path.join(packageRoot, 'bin', 'x64', 'mxc_ffi.dll');
  if (digest(await fs.readFile(ffi)) !== MXC_FIXED_NATIVE_BINARY_SHA256) {
    throw new Error('mxc-sdk-native-library-mismatch');
  }
  return actual;
}

export const MXC_HOST_VALIDATION_REQUIRED_CASES = REQUIRED_CASES;
