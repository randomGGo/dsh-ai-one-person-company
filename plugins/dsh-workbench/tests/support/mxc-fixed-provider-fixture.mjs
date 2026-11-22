import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createMxcFixedContractProvider, installMxcHostValidationRecord,
  MXC_FIXED_KOFFI_NATIVE_TREE_SHA256, MXC_FIXED_KOFFI_TREE_SHA256, MXC_FIXED_PACKAGE_TREE_SHA256,
  MXC_FIXED_SEMVER_TREE_SHA256, MXC_HOST_VALIDATION_REQUIRED_CASES } from '../../src/host/mxc-fixed-contract-provider.mjs';
import { OS_RUNNER_POLICY_SIGNATURE } from '../../src/shared/os-execution-evidence.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const digestTree = { sdkTreeSha256: MXC_FIXED_PACKAGE_TREE_SHA256, koffiTreeSha256: MXC_FIXED_KOFFI_TREE_SHA256,
  semverTreeSha256: MXC_FIXED_SEMVER_TREE_SHA256, koffiNativeTreeSha256: MXC_FIXED_KOFFI_NATIVE_TREE_SHA256 };

export function stageRoots(packageRoot = process.env.B03_MXC_STAGE_PACKAGE) {
  if (typeof packageRoot !== 'string' || !path.isAbsolute(packageRoot)) throw new Error('synthetic-stage-package-path-required');
  return { packageRoot, packageJsonPath: path.join(packageRoot, 'package.json'),
    koffiRoot: path.join(packageRoot, 'node_modules', 'koffi'), koffiPackage: path.join(packageRoot, 'node_modules', 'koffi', 'package.json'),
    semverPackage: path.join(packageRoot, 'node_modules', 'semver', 'package.json'),
    koffiNativeRoot: path.join(packageRoot, 'node_modules', '@koromix', 'koffi-win32-x64'),
    koffiNativePackage: path.join(packageRoot, 'node_modules', '@koromix', 'koffi-win32-x64', 'package.json') };
}

export function fullSyntheticProbeOutput() {
  const probeKeys = ['baseContainerApiPresent', 'nativeCaptureAvailable', 'guardedCaptureAvailable', 'bfscfgPresent',
    'bfsCompiledIn', 'baseContainerSupportsDenyPaths', 'baseContainerSupportsEnumeratePaths',
    'baseContainerSupportsIngressHostLoopbackAllow', 'baseContainerSupportsIdentitylessLoopbackProxy',
    'isolationSessionAvailable', 'hyperlightAvailable'];
  const uiKeys = ['canBlockClipboardRead', 'canBlockClipboardWrite', 'canBlockInputInjection',
    'canBlockInputMethodChanges', 'canBlockExternalUiObjects', 'canBlockGlobalUiNamespace', 'canBlockDesktopSwitching',
    'canBlockLogoffOrShutdown', 'canBlockSystemParameterChanges', 'canBlockDisplaySettingsChanges'];
  return { tier: 'base-container', needsDaclAugmentation: false, warnings: [],
    probes: { ...Object.fromEntries(probeKeys.map((key) => [key, true])), uiCapabilities: Object.fromEntries(uiKeys.map((key) => [key, true])) } };
}

export async function createSyntheticMxcProviderFixture({ baseDir = process.cwd(), stagePackage = process.env.B03_MXC_STAGE_PACKAGE,
  processHandle = { id: 0, standardOutput: null, standardError: null, warnings: [], wait: async () => ({ exitCode: 0 }), kill() {}, dispose() {} },
  importModuleOverride = null } = {}) {
  const temp = path.join(baseDir, `.mxc-fixed-provider-${randomUUID()}`);
  await fs.mkdir(temp);
  const stateDir = path.join(temp, 'state');
  await fs.mkdir(stateDir);
  const roots = stageRoots(stagePackage);
  const hostFacts = { platform: 'win32', arch: 'x64', version: os.version(), release: os.release(), hostname: 'synthetic-host',
    username: 'synthetic-owner', runtimePath: path.resolve(process.execPath), runtimeVersion: '24.21.1', runtimeBinarySha256: 'e'.repeat(64) };
  const now = Date.now();
  const logs = [];
  for (const [index, item] of MXC_HOST_VALIDATION_REQUIRED_CASES.entries()) {
    const file = path.join(stateDir, `validation-${index}.log`);
    const bytes = Buffer.from(`synthetic validation evidence: ${item}\n`);
    await fs.writeFile(file, bytes);
    logs.push({ case: item, path: file, sha256: hash(bytes) });
  }
  const hostFingerprint = hash(JSON.stringify([hostFacts.platform, hostFacts.arch, hostFacts.version, hostFacts.release,
    hostFacts.hostname, hostFacts.username, hostFacts.runtimePath, hostFacts.runtimeVersion, hostFacts.runtimeBinarySha256]));
  const evidence = { schema: 'dsh-os-host-validation/v1', status: 'passed', hostFingerprint,
    hostPlatform: hostFacts.platform, hostArchitecture: hostFacts.arch, hostOsVersion: hostFacts.version,
    hostOsRelease: hostFacts.release, runtimeVersion: hostFacts.runtimeVersion, runtimePath: hostFacts.runtimePath,
    runtimeBinarySha256: hostFacts.runtimeBinarySha256, ...digestTree, runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE,
    minimumOsVersion: 'unknown', minimumVersionVerified: false, validationCases: [...MXC_HOST_VALIDATION_REQUIRED_CASES],
    verifiedCapabilities: ['project_files', 'terminal', 'network'], validatedAt: now - 1000, expiresAt: now + 60_000,
    validationLogs: logs };
  const validationEvidencePath = path.join(stateDir, 'source-validation-evidence.json');
  await fs.writeFile(validationEvidencePath, `${JSON.stringify(evidence)}\n`);
  const record = await installMxcHostValidationRecord({ stateDir, validationEvidencePath, hostFacts,
    runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE, resolvePackageRootForTest: async () => roots });
  const calls = { imports: [], probeCount: 0, rawSpawnCount: 0, probeJson: null, spawnRequest: null, spawnExperimental: null };
  const provider = createMxcFixedContractProvider({ runtimeDir: temp, stateDir, runnerPolicySignature: OS_RUNNER_POLICY_SIGNATURE,
    runtime: { platform: 'win32', arch: 'x64', version: '24.21.1' }, getHostFacts: async () => hostFacts,
    resolvePackageRootForTest: async () => roots,
    assertLoadedNativeForTest: (expected, loaded) => path.resolve(expected) === path.resolve(roots.koffiNativeRoot, 'win32_x64', 'koffi.node') && loaded.length === 0,
    importModule: async (url) => {
      const file = new URL(url).pathname;
      calls.imports.push(file);
      if (typeof importModuleOverride === 'function') return importModuleOverride(url, calls, processHandle);
      if (file.endsWith('/probe.js')) return { readProbeJson(value) { calls.probeCount += 1; calls.probeJson = value; return JSON.stringify(fullSyntheticProbeOutput()); } };
      if (file.endsWith('/streaming.js')) return { spawnBindingSandboxProcess(request, experimental) {
        calls.rawSpawnCount += 1; calls.spawnRequest = request; calls.spawnExperimental = experimental; return processHandle;
      } };
      throw new Error('unexpected-synthetic-module');
    } });
  return { temp, stateDir, roots, hostFacts, record, evidence, calls, provider };
}
