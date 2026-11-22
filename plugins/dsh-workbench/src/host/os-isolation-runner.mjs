import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executionPermissionScopeSignature } from '../shared/execution-permissions.mjs';
import { captureOsExecutionEvidence, OS_RUNNER_ID, OS_RUNNER_POLICY_SIGNATURE } from '../shared/os-execution-evidence.mjs';
import { toMxcOneShotRequest, MXC_FIXED_NATIVE_BINARY_SHA256 } from './mxc-fixed-contract-provider.mjs';

export { OS_RUNNER_ID, OS_RUNNER_POLICY_SIGNATURE };

const MAX_OUTPUT_BYTES = 1024 * 1024;
const STOP_WAIT_MS = 1_000;
const PROCESS_WAIT_MS = 31_000;

function normalizeArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 32
    || argv.some((part) => typeof part !== 'string' || !part || /[\0\r\n]/u.test(part))) {
    throw new Error('os-runner-command-invalid');
  }
  return [...argv];
}

function fileDigest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function hostValidationRecordDigest(record) {
  return createHash('sha256').update(JSON.stringify(record), 'utf8').digest('hex');
}

export function resolveOsActionExecutable(argv, { hostPlatform = process.platform, environment = process.env } = {}) {
  const args = normalizeArgv(argv);
  if (path.isAbsolute(args[0])) return args;
  const alias = args[0].trim().toLowerCase().replace(/\\/gu, '/').split('/').at(-1);
  const executableNames = hostPlatform === 'win32'
    ? ({ node: ['node.exe'], python: ['python.exe'], python3: ['python3.exe'] }[alias] ?? [])
    : ({ node: ['node'], python: ['python'], python3: ['python3'] }[alias] ?? []);
  if (!executableNames.length) throw new Error('os-action-host-runtime-alias-unsupported');
  const pathValue = environment.Path ?? environment.PATH ?? '';
  for (const directory of pathValue.split(path.delimiter).filter((value) => value && path.isAbsolute(value))) {
    for (const name of executableNames) {
      const candidate = path.join(directory, name);
      try {
        const stat = fs.lstatSync(candidate);
        if (!stat.isFile() || stat.isSymbolicLink()
          || hostPlatform === 'win32' && (stat.attributes & 0x400) !== 0) continue;
        const canonical = fs.realpathSync.native(candidate);
        if (path.basename(canonical).toLowerCase() !== name.toLowerCase()) continue;
        return [canonical, ...args.slice(1)];
      } catch { /* Continue through the captured Host PATH entries. */ }
    }
  }
  throw new Error('os-action-host-runtime-unavailable');
}

function canonicalDirectory(root, relative) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/u).some((part) => !part || part === '.' || part === '..')) throw new Error('os-runner-directory-invalid');
  const canonicalRoot = fs.realpathSync.native(root);
  const canonical = fs.realpathSync.native(path.resolve(canonicalRoot, relative));
  const rel = path.relative(canonicalRoot, canonical);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('os-runner-directory-outside-project');
  let current = canonicalRoot;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || (process.platform === 'win32' && (stat.attributes & 0x400) !== 0)) throw new Error('os-runner-directory-reparse-point');
  }
  if (!fs.statSync(canonical).isDirectory()) throw new Error('os-runner-directory-not-found');
  return canonical;
}

function commandFileIdentity(argv, directories) {
  if (!path.isAbsolute(argv[0])) throw new Error('os-runner-executable-must-be-absolute');
  const executable = fs.realpathSync.native(argv[0]);
  const executableStat = fs.lstatSync(argv[0]);
  if (!executableStat.isFile() || executableStat.isSymbolicLink()) throw new Error('os-runner-executable-invalid');
  const identity = { argv, executable, executableSha256: fileDigest(executable), script: null, scriptSha256: null, inlineCodeSha256: null };
  const name = path.basename(executable).toLowerCase();
  if (/\.(?:cmd|bat)$/u.test(name)) throw new Error('os-runner-batch-file-unsupported');
  const nodeInterpreter = /^node(?:\.exe)?$/u.test(name);
  const pythonInterpreter = /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/u.test(name);
  const powerShellInterpreter = /^(?:powershell|pwsh)(?:\.exe)?$/u.test(name);
  const commandInterpreter = /^cmd(?:\.exe)?$/u.test(name);
  const posixShellInterpreter = /^(?:(?:ba|z|da|fi)?sh)(?:\.exe)?$/u.test(name);
  const scriptInterpreter = nodeInterpreter || pythonInterpreter || powerShellInterpreter || commandInterpreter || posixShellInterpreter;
  if (scriptInterpreter) {
    let codeIndex = -1;
    let scriptIndex = 1;
    if (nodeInterpreter && ['-e', '--eval'].includes(argv[1])) codeIndex = 2;
    else if (pythonInterpreter && argv[1] === '-c') codeIndex = 2;
    else if (posixShellInterpreter && argv[1] === '-c') codeIndex = 2;
    else if (commandInterpreter && argv.length === 5 && argv[1].toUpperCase() === '/D'
      && argv[2].toUpperCase() === '/S' && argv[3].toUpperCase() === '/C') codeIndex = 4;
    else if (powerShellInterpreter) {
      const mode = argv.findIndex((part) => ['-command', '-file'].includes(part.toLowerCase()));
      const options = argv.slice(1, mode).map((part) => part.toLowerCase());
      const safeOptions = options.every((option) => ['-nologo', '-noprofile', '-noninteractive'].includes(option));
      if (mode > 0 && safeOptions && argv[mode].toLowerCase() === '-command' && mode === argv.length - 2) codeIndex = mode + 1;
      else if (mode > 0 && safeOptions && argv[mode].toLowerCase() === '-file') scriptIndex = mode + 1;
    }
    if (codeIndex >= 0) {
      if (typeof argv[codeIndex] !== 'string' || !argv[codeIndex].trim()) throw new Error('os-runner-inline-code-required');
      identity.inlineCodeSha256 = createHash('sha256').update(argv[codeIndex], 'utf8').digest('hex');
      return identity;
    }
    const script = argv[scriptIndex];
    if (!script || !path.isAbsolute(script)) throw new Error('os-runner-script-path-required');
    const canonicalScript = fs.realpathSync.native(script);
    const stat = fs.lstatSync(script);
    if (!stat.isFile() || stat.isSymbolicLink() || !directories.some((directory) => {
      const rel = path.relative(directory, canonicalScript);
      return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    })) throw new Error('os-runner-script-outside-approved-directory');
    identity.script = canonicalScript;
    identity.scriptSha256 = fileDigest(canonicalScript);
  } else if (commandInterpreter || posixShellInterpreter || powerShellInterpreter) {
    throw new Error('os-runner-shell-argv-unsupported');
  }
  return identity;
}

export function resolveOsExecutionPlan(scope, { projectRoot, hostPlatform = process.platform } = {}) {
  if (scope?.domains?.length || scope?.tools?.some((tool) => ['browser', 'public_network'].includes(tool))) throw new Error('os-runner-network-scope-unsupported');
  if (scope?.tools?.some((tool) => !['project_files', 'terminal'].includes(tool))
    || scope?.sideEffects?.some((effect) => !['read_only', 'write_project_files'].includes(effect))) throw new Error('os-runner-scope-unsupported');
  if (scope?.terminalCommands?.length !== 1) throw new Error('os-runner-requires-one-exact-command');
  const argv = normalizeArgv(scope.terminalCommands[0]);
  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) throw new Error('os-runner-project-root-unavailable');
  const root = fs.realpathSync.native(projectRoot);
  const directories = [...new Set((scope.directories ?? []).map((relative) => canonicalDirectory(root, relative)))];
  if (!directories.length) throw new Error('os-runner-project-directory-required');
  const directoryIdentities = directories.map((directory) => {
    const stat = fs.statSync(directory, { bigint: true });
    return { path: directory, device: String(stat.dev), file: String(stat.ino) };
  });
  const rootStat = fs.statSync(root, { bigint: true });
  const rootIdentity = { path: root, device: String(rootStat.dev), file: String(rootStat.ino) };
  const command = commandFileIdentity(argv, directories);
  const scopeSignature = executionPermissionScopeSignature(scope);
  const planDigest = createHash('sha256').update(JSON.stringify([OS_RUNNER_POLICY_SIGNATURE, hostPlatform, scopeSignature, rootIdentity, directoryIdentities, command]), 'utf8').digest('hex');
  return Object.freeze({ runnerId: OS_RUNNER_ID, policySignature: OS_RUNNER_POLICY_SIGNATURE, hostPlatform, projectRoot: root,
    rootIdentity, directories, directoryIdentities, command, scopeSignature, planDigest });
}

export function resolveOwnerGrantedProjectRoot(store, handoffId, proof) {
  const grant = store?.getExecutionPermissionGrant?.(handoffId, proof?.permissionRequestId);
  if (!grant || grant.grantId !== proof?.grantId || grant.planDigest !== proof?.planDigest
    || grant.scopeSignature !== proof?.scopeSignature || grant.projectRoot !== proof?.projectRoot
    || grant.expiresAt <= Date.now() || !['active', 'consumed'].includes(grant.status)
    || grant.status === 'consumed' && grant.requestId !== proof?.requestId
    || grant.status === 'active' && proof?.requestId != null) return null;
  return grant.projectRoot;
}

export function createOsSdkRequest(scope, plan, hostPlatform = process.platform) {
  return normalizeProcessRequest(scope, plan, hostPlatform);
}

function quoteArg(value, platform) {
  if (/[\r\n\0]/u.test(value)) throw new Error('os-runner-command-invalid');
  if (platform !== 'win32') return `'${value.replaceAll("'", "'\\''")}'`;
  let quoted = '"';
  let slashes = 0;
  for (const char of value) {
    if (char === '\\') { slashes += 1; continue; }
    quoted += '\\'.repeat(char === '"' ? slashes * 2 + 1 : slashes) + char;
    slashes = 0;
  }
  return `${quoted}${'\\'.repeat(slashes * 2)}"`;
}

function readStream(stream, limit, chunks) {
  return new Promise((resolve, reject) => {
    if (!stream) return resolve();
    let capturedBytes = 0;
    let truncated = false;
    chunks.truncated = false;
    stream.on('data', (chunk) => {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = Math.max(0, limit - capturedBytes);
      if (remaining) chunks.push(value.subarray(0, remaining));
      capturedBytes += Math.min(value.length, remaining);
      if (value.length > remaining) {
        truncated = true;
        chunks.truncated = true;
      }
    });
    stream.once('end', () => resolve({ truncated }));
    stream.once('error', reject);
  });
}

function bounded(promise, timeoutMs) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then((value) => ({ settled: true, value }), (error) => ({ settled: true, error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ settled: false }), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
}

function localOutput(chunks, truncated, incomplete = false) {
  const text = Buffer.concat(chunks).toString('utf8');
  const notes = [];
  if (truncated) notes.push(`[truncated after ${MAX_OUTPUT_BYTES} bytes]`);
  if (incomplete) notes.push('[capture incomplete: stream did not close before the bounded wait]');
  return notes.length ? `${text}\n${notes.join('\n')}` : text;
}

function normalizeProcessRequest(scope, plan, hostPlatform, timeoutMs = 30_000) {
  const argv = normalizeArgv(scope.terminalCommands[0]);
  if (JSON.stringify(argv) !== JSON.stringify(plan.command.argv)) throw new Error('os-runner-command-approval-mismatch');
  const readwritePaths = scope.sideEffects?.includes('write_project_files') ? plan.directories : [];
  const readonlyPaths = scope.sideEffects?.includes('write_project_files') ? [] : plan.directories;
  const nodePath = process.execPath;
  const runtimeDirs = [path.dirname(nodePath)];
  const files = [nodePath, plan.command.executable, ...(plan.command.script ? [plan.command.script] : [])];
  if (hostPlatform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    files.push(path.join(systemRoot, 'System32', 'kernel32.dll'));
  }
  return {
    command: argv.map((part) => quoteArg(part, hostPlatform)).join(' '),
    containment: { type: hostPlatform === 'win32' ? 'processcontainer' : hostPlatform === 'darwin' ? 'seatbelt' : 'bubblewrap' },
    filesystem: {
      readonlyPaths: [...new Set([...files, ...readonlyPaths])],
      readwritePaths,
      deniedPaths: [],
      clearPolicyOnExit: true,
    },
    network: { egress: { default: 'deny' }, ingress: { default: 'deny', hostLoopback: 'deny' } },
    ui: { disable: true, clipboard: 'none', allowInputInjection: false },
    timeoutMs,
    workingDirectory: plan.directories[0],
    environment: hostPlatform === 'win32'
      ? { PATH: runtimeDirs.join(';'), SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', LOCALAPPDATA: plan.projectRoot, TEMP: plan.projectRoot, TMP: plan.projectRoot }
      : { PATH: runtimeDirs.join(':'), HOME: plan.projectRoot, TMPDIR: plan.projectRoot },
    inheritDefaultEnvironment: false,
    containerName: `dsh-workbench-${randomUUID()}`,
  };
}

export function createOsIsolationRunner({ provider = null,
  hostPlatform = process.platform, resolveProjectRoot, getEnvironmentEvidence = null, assertCurrentAuthorization = null,
  recordLocalReceipt = null } = {}) {
  if (!provider || typeof provider.probe !== 'function' || typeof provider.spawn !== 'function'
    || typeof provider.getHostValidationRecord !== 'function' || typeof resolveProjectRoot !== 'function') {
    throw new Error('os-runner-dependencies-invalid');
  }
  const sessions = new Map();
  const environmentEvidence = new Map();
  const preparedRequests = new Map();
  const persistLocalReceipt = async (entry) => {
    if (typeof recordLocalReceipt !== 'function' || entry.localReceiptPromise || !entry.result) return entry.localReceiptPromise;
    entry.localReceiptPromise = Promise.resolve().then(() => recordLocalReceipt({
      proposalId: entry.proof.osActionProposalId ?? null, childHandoffId: entry.proof.handoffId,
      requestId: entry.proof.requestId, sessionId: entry.sessionId, status: entry.result.status, exitCode: entry.result.exitCode ?? null,
      stdout: entry.result.stdout ?? '', stderr: entry.result.stderr ?? entry.result.localError ?? '',
    })).then((receipt) => { entry.result.receiptId = receipt?.receiptId ?? null; return receipt; })
      .catch(() => { entry.result.status = 'unknown'; entry.result.receiptId = null; return null; });
    return entry.localReceiptPromise;
  };
  const clearExpiryTimer = (entry) => {
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
    entry.expiryTimer = null;
    entry.resolveExpiry = null;
  };
  const attachProcess = (entry, process) => {
    entry.process = process;
    entry.stdoutChunks = [];
    entry.stderrChunks = [];
    entry.stdoutCapture = readStream(process.standardOutput, MAX_OUTPUT_BYTES, entry.stdoutChunks);
    entry.stderrCapture = readStream(process.standardError, MAX_OUTPUT_BYTES, entry.stderrChunks);
    void entry.stdoutCapture.catch(() => { if (entry.process === process && entry.state === 'running') void requestStop(entry, 'unknown'); });
    void entry.stderrCapture.catch(() => { if (entry.process === process && entry.state === 'running') void requestStop(entry, 'unknown'); });
    entry.waitPromise = Promise.resolve().then(() => process.wait()).then((value) => ({ value }), (error) => ({ error }));
  };
  const stopProcess = (entry, process, status) => {
    if (entry.stopPromise) return entry.stopPromise;
    entry.cancelRequested = true;
    entry.stopPromise = (async () => {
      try { process.kill(); } catch {}
      const [waited, stdout, stderr] = await Promise.all([
        bounded(entry.waitPromise, STOP_WAIT_MS),
        bounded(entry.stdoutCapture, STOP_WAIT_MS),
        bounded(entry.stderrCapture, STOP_WAIT_MS),
      ]);
      const waitResult = waited.value?.value;
      const exitConfirmed = waited.settled && !waited.error && !waited.value?.error && waitResult
        && (Number.isInteger(waitResult.exitCode) || waitResult.timedOut === true);
      const stopped = Boolean(exitConfirmed);
      try { process.dispose?.(); } catch {}
      const outcome = waited.value?.value ?? null;
      entry.result = { status: stopped ? status : 'unknown', exitCode: outcome?.exitCode ?? null,
        timedOut: status === 'timed_out', stdout: localOutput(entry.stdoutChunks ?? [], entry.stdoutChunks?.truncated === true,
          !stdout.settled || Boolean(stdout.error)),
        stderr: localOutput(entry.stderrChunks ?? [], entry.stderrChunks?.truncated === true, !stderr.settled || Boolean(stderr.error)),
        warnings: [...(process.warnings ?? [])],
        error: stopped ? undefined : 'os-runner-stop-unconfirmed', appliedEvidence: entry.appliedEvidence ?? null };
      entry.process = null;
      entry.state = stopped ? 'terminal' : 'unknown';
      clearExpiryTimer(entry);
      await persistLocalReceipt(entry);
      return entry.result;
    })();
    return entry.stopPromise;
  };
  const requestStop = (entry, status) => {
    if (entry.state === 'terminal' && entry.result) return Promise.resolve(entry.result);
    entry.cancelRequested = true;
    if (status === 'timed_out') entry.expired = true;
    if (status === 'unknown') entry.state = 'unknown';
    else entry.state = 'cancelling';
    entry.resolveStop?.(status);
    if (entry.process) return stopProcess(entry, entry.process, status);
    clearExpiryTimer(entry);
    return Promise.resolve(null);
  };
  return Object.freeze({
    runnerId: OS_RUNNER_ID,
    handlesAgentInstructions: true,
    getEnvironmentEvidence(planDigest) {
      return (typeof getEnvironmentEvidence === 'function' ? getEnvironmentEvidence(planDigest) : null)
        ?? environmentEvidence.get(planDigest) ?? null;
    },
    async probeEnvironment({ proof } = {}) {
      if (!proof || proof.mode !== 'os-prepared-proof' || proof.runnerId !== OS_RUNNER_ID
        || proof.expiresAt <= Date.now() || hostPlatform !== 'win32') {
        throw new Error('os-runner-preflight-unavailable');
      }
      const hostRecord = await provider.getHostValidationRecord();
      const projectRoot = await resolveProjectRoot(proof.handoffId, proof.scope.directories, proof);
      const plan = resolveOsExecutionPlan(proof.scope, { projectRoot, hostPlatform });
      if (plan.planDigest !== proof.planDigest || plan.scopeSignature !== proof.scopeSignature) throw new Error('os-runner-approved-plan-stale');
      const remainingMs = Math.min(proof.expiresAt, hostRecord.expiresAt) - Date.now();
      if (remainingMs <= 0) throw new Error('os-runner-authorization-expired');
      const hostRequest = normalizeProcessRequest(proof.scope, plan, hostPlatform, Math.min(30_000, remainingMs));
      const request = toMxcOneShotRequest(hostRequest);
      if (typeof provider.assertProtectedStateScopeSafe !== 'function') throw new Error('os-runner-protected-state-scope-check-unavailable');
      await provider.assertProtectedStateScopeSafe([...request.filesystem.readonlyPaths, ...request.filesystem.readwritePaths]);
      const wireRequestSha256 = createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex');
      const hostRecordDigest = hostValidationRecordDigest(hostRecord);
      const assertHostRecordCurrent = async () => {
        const current = await provider.getHostValidationRecord();
        if (!current || current.expiresAt <= Date.now() || hostValidationRecordDigest(current) !== hostRecordDigest) {
          throw new Error('os-runner-host-validation-record-changed');
        }
      };
      const assertPreparedAuthorization = () => {
        if (typeof assertCurrentAuthorization !== 'function') throw new Error('os-runner-authorization-recheck-unavailable');
        const current = assertCurrentAuthorization({ handoffId: proof.handoffId, permissionRequestId: proof.permissionRequestId,
          phase: 'probe', grantId: proof.grantId, planDigest: proof.planDigest, scopeSignature: proof.scopeSignature });
        if (current?.mode !== 'os-prepared-proof' || current.grantId !== proof.grantId
          || current.permissionRequestId !== proof.permissionRequestId || current.planDigest !== proof.planDigest
          || current.scopeSignature !== proof.scopeSignature || current.expiresAt !== proof.expiresAt) {
          throw new Error('os-runner-authorization-changed-before-probe');
        }
      };
      const probe = await provider.probe(request, { expectedRecordId: hostRecord.recordId,
        beforeProbe: async () => {
          const currentRoot = await resolveProjectRoot(proof.handoffId, proof.scope.directories, proof);
          const currentPlan = resolveOsExecutionPlan(proof.scope, { projectRoot: currentRoot, hostPlatform });
          if (path.resolve(currentRoot) !== path.resolve(projectRoot) || currentPlan.planDigest !== proof.planDigest
            || currentPlan.scopeSignature !== proof.scopeSignature) throw new Error('os-runner-approved-plan-changed-before-probe');
          assertPreparedAuthorization();
          await assertHostRecordCurrent();
        },
        assertBeforeProbe: assertPreparedAuthorization });
      assertPreparedAuthorization();
      await assertHostRecordCurrent();
      const finalRoot = await resolveProjectRoot(proof.handoffId, proof.scope.directories, proof);
      const finalPlan = resolveOsExecutionPlan(proof.scope, { projectRoot: finalRoot, hostPlatform });
      assertPreparedAuthorization();
      await assertHostRecordCurrent();
      if (path.resolve(finalRoot) !== path.resolve(projectRoot) || finalPlan.planDigest !== proof.planDigest
        || finalPlan.scopeSignature !== proof.scopeSignature) throw new Error('os-runner-approved-plan-changed-after-probe');
      const receiptExpiresAt = Math.min(proof.expiresAt, hostRecord.expiresAt, Date.now() + 5 * 60 * 1000);
      const receipt = Object.freeze({ kind: 'environment_capability_readiness', enforcementLayer: 'host_validation_record+request_probe', status: 'host_validated',
        hostPlatform, hostOsVersion: os.version(), hostOsRelease: os.release(), supportedOsVersion: os.version(), minimumOsVersion: 'unknown',
        runnerId: OS_RUNNER_ID, handoffId: proof.handoffId, grantId: proof.grantId, permissionRequestId: proof.permissionRequestId,
        scopeSignature: proof.scopeSignature, authorizationRef: proof.authorizationRef, expiresAt: proof.expiresAt,
        receiptExpiresAt, backendId: 'mxc-processcontainer', backendVersion: `1.0.1:${probe.tier}`, sdkVersion: '1.0.1',
        nativeBinarySha256: MXC_FIXED_NATIVE_BINARY_SHA256,
        componentState: 'available', tier: probe.tier, needsDaclAugmentation: false,
        capabilities: [...hostRecord.verifiedCapabilities], minimumVersion: 'unknown', minimumVersionVerified: false,
        hostValidationScope: 'current-host-fixed-policy', hostValidationRecordId: hostRecord.recordId,
        hostFingerprint: hostRecord.hostFingerprint, hostValidationEvidenceSha256: hostRecord.validationEvidenceSha256,
        hostValidationExpiresAt: hostRecord.expiresAt, wireRequestSha256, probeWarnings: [...probe.warnings],
        sdkTreeSha256: hostRecord.sdkTreeSha256, koffiTreeSha256: hostRecord.koffiTreeSha256,
        semverTreeSha256: hostRecord.semverTreeSha256, koffiNativeTreeSha256: hostRecord.koffiNativeTreeSha256,
        evidenceRef: `mxc-host-request-probe:${createHash('sha256').update(JSON.stringify([hostRecord.recordId, wireRequestSha256, probe]), 'utf8').digest('hex')}`,
        planDigest: proof.planDigest, policySignature: proof.policySignature });
      environmentEvidence.set(proof.planDigest, receipt);
      preparedRequests.set(proof.planDigest, { request, hostRecordId: hostRecord.recordId, hostRecordDigest, wireRequestSha256 });
      return receipt;
    },
    async create({ sessionId, scopeProof } = {}) {
      if (!sessionId || scopeProof?.mode !== 'os-prepared-proof' || scopeProof.runnerId !== OS_RUNNER_ID
        || sessions.has(sessionId) || typeof scopeProof.environmentEvidenceDigest !== 'string') throw new Error('os-runner-prepared-proof-required');
      const proof = structuredClone(scopeProof);
      const initialEnvironment = captureOsExecutionEvidence(proof, this.getEnvironmentEvidence(proof.planDigest),
        { hostPlatform, hostOsVersion: os.version() });
      if (initialEnvironment.digest !== proof.environmentEvidenceDigest) throw new Error('os-runner-environment-evidence-stale');
      const root = await resolveProjectRoot(proof.handoffId, proof.scope.directories, proof);
      const currentEnvironment = captureOsExecutionEvidence(proof, this.getEnvironmentEvidence(proof.planDigest),
        { hostPlatform, hostOsVersion: os.version() });
      if (currentEnvironment.digest !== initialEnvironment.digest) throw new Error('os-runner-environment-evidence-changed-during-create');
      if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('os-runner-project-root-unavailable');
      const plan = resolveOsExecutionPlan(proof.scope, { projectRoot: root, hostPlatform });
      if (plan.planDigest !== proof.planDigest || plan.policySignature !== proof.policySignature
        || plan.hostPlatform !== proof.hostPlatform || plan.scopeSignature !== proof.scopeSignature) {
        throw new Error('os-runner-approved-plan-stale');
      }
      const prepared = preparedRequests.get(proof.planDigest);
      if (!prepared || prepared.wireRequestSha256 !== initialEnvironment.identity.wireRequestSha256
        || prepared.hostRecordId !== initialEnvironment.identity.hostValidationRecordId) throw new Error('os-runner-prepared-wire-request-unavailable');
      const currentHostRecord = await provider.getHostValidationRecord();
      if (!currentHostRecord || currentHostRecord.expiresAt <= Date.now()
        || hostValidationRecordDigest(currentHostRecord) !== prepared.hostRecordDigest) throw new Error('os-runner-host-validation-record-changed');
      if (typeof provider.assertProtectedStateScopeSafe !== 'function') throw new Error('os-runner-protected-state-scope-check-unavailable');
      await provider.assertProtectedStateScopeSafe([...prepared.request.filesystem.readonlyPaths, ...prepared.request.filesystem.readwritePaths]);
      const postScopeCheck = await provider.getHostValidationRecord();
      if (!postScopeCheck || postScopeCheck.expiresAt <= Date.now()
        || hostValidationRecordDigest(postScopeCheck) !== prepared.hostRecordDigest) throw new Error('os-runner-host-validation-record-changed');
      let resolveStartup;
      const startup = new Promise((resolve) => { resolveStartup = resolve; });
      let resolveStop;
      const stopSignal = new Promise((resolve) => { resolveStop = resolve; });
      sessions.set(sessionId, { sessionId, proof, plan, root, request: prepared.request,
        hostRecordId: prepared.hostRecordId, environmentIdentity: initialEnvironment.identity,
        environmentEvidenceDigest: initialEnvironment.digest,
        authorizationDeadline: Math.min(proof.expiresAt, initialEnvironment.identity.receiptExpiresAt), process: null,
        state: 'prepared', result: null, starting: null, startup, resolveStartup,
        expiryTimer: null, resolveExpiry: null, stopSignal, resolveStop, expired: false });
      return { sessionId };
    },
    async prompt({ sessionId, scopeProof } = {}, signal) {
      const entry = sessions.get(sessionId);
      if (!entry) throw new Error('os-runner-prompt-proof-mismatch');
      const promptProof = scopeProof && typeof scopeProof === 'object' ? structuredClone(scopeProof) : null;
      let abort = null;
      let accepted = false;
      try {
      if (!entry || entry.state !== 'prepared' || promptProof?.mode !== 'os-prepared-proof'
        || promptProof.scopeSignature !== entry.proof.scopeSignature || promptProof.grantId !== entry.proof.grantId
        || promptProof.requestId !== entry.proof.requestId || promptProof.planDigest !== entry.proof.planDigest
        || promptProof.handoffId !== entry.proof.handoffId || promptProof.permissionRequestId !== entry.proof.permissionRequestId
        || promptProof.expiresAt !== entry.proof.expiresAt
        || promptProof.environmentEvidenceDigest !== entry.environmentEvidenceDigest
        || JSON.stringify(promptProof.scope) !== JSON.stringify(entry.proof.scope)
        || entry.authorizationDeadline <= Date.now() || typeof promptProof.intentId !== 'string'
        || !promptProof.intentId || typeof promptProof.intentAt !== 'string') throw new Error('os-runner-prompt-proof-mismatch');
      if (signal?.aborted) throw new Error('os-runner-cancelled-before-start');
      const assertEnvironmentIdentity = () => {
        if (entry.authorizationDeadline <= Date.now() || entry.expired) throw new Error('os-runner-authorization-expired');
        const current = captureOsExecutionEvidence(entry.proof, this.getEnvironmentEvidence(entry.proof.planDigest),
          { hostPlatform, hostOsVersion: os.version() });
        if (current.digest !== entry.environmentEvidenceDigest) throw new Error('os-runner-environment-evidence-changed');
        return current.identity;
      };
      assertEnvironmentIdentity();
      const currentRoot = await resolveProjectRoot(entry.proof.handoffId, entry.proof.scope.directories, entry.proof);
      assertEnvironmentIdentity();
      if (typeof currentRoot !== 'string' || path.resolve(currentRoot) !== path.resolve(entry.root)) throw new Error('os-runner-project-root-changed');
      const currentPlan = resolveOsExecutionPlan(entry.proof.scope, { projectRoot: currentRoot, hostPlatform });
      if (currentPlan.planDigest !== entry.plan.planDigest || currentPlan.planDigest !== entry.proof.planDigest) throw new Error('os-runner-approved-plan-stale');
      const request = entry.request;
      if (!request || createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex') !== entry.environmentIdentity.wireRequestSha256) {
        throw new Error('os-runner-wire-request-changed');
      }
      if (entry.expired || entry.cancelRequested || entry.closed || signal?.aborted) throw new Error('os-runner-cancelled-before-start');
      if (entry.authorizationDeadline <= Date.now()) {
        entry.expired = true;
        await requestStop(entry, 'timed_out');
        throw new Error('os-runner-authorization-expired');
      }
      const remainingMs = entry.authorizationDeadline - Date.now();
      if (remainingMs <= 0) throw new Error('os-runner-authorization-expired');
      entry.expiryTimer = setTimeout(() => {
        entry.expiryTimer = null;
        void requestStop(entry, 'timed_out');
      }, remainingMs);
      abort = () => { void requestStop(entry, 'cancelled'); };
      if (signal) {
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }
      entry.state = 'starting';
      const spawnPromise = Promise.resolve().then(() => {
        if (entry.authorizationDeadline <= Date.now() || entry.expired || entry.cancelRequested || entry.closed || signal?.aborted) {
          entry.expired ||= entry.authorizationDeadline <= Date.now();
          void requestStop(entry, entry.expired ? 'timed_out' : 'cancelled');
          throw new Error(entry.expired ? 'os-runner-authorization-expired' : 'os-runner-cancelled-before-start');
        }
        entry.spawnInvoked = true;
        return provider.spawn(request, {
          expectedRecordId: entry.hostRecordId,
          beforeSpawn: async () => {
            assertEnvironmentIdentity();
            const spawnRoot = await resolveProjectRoot(entry.proof.handoffId, entry.proof.scope.directories, entry.proof);
            assertEnvironmentIdentity();
            if (typeof spawnRoot !== 'string' || path.resolve(spawnRoot) !== path.resolve(entry.root)) throw new Error('os-runner-project-root-changed');
            const spawnPlan = resolveOsExecutionPlan(entry.proof.scope, { projectRoot: spawnRoot, hostPlatform });
            if (spawnPlan.planDigest !== entry.plan.planDigest || spawnPlan.planDigest !== entry.proof.planDigest
              || spawnPlan.scopeSignature !== entry.proof.scopeSignature) throw new Error('os-runner-approved-input-changed-during-sdk-load');
          },
          assertBeforeSpawn: () => {
            assertEnvironmentIdentity();
            if (entry.expired || entry.cancelRequested || entry.closed || signal?.aborted
              || entry.authorizationDeadline <= Date.now()) throw new Error('os-runner-cancelled-before-start');
            if (typeof assertCurrentAuthorization !== 'function') throw new Error('os-runner-authorization-recheck-unavailable');
            const current = assertCurrentAuthorization({ handoffId: entry.proof.handoffId, phase: 'prompt',
              requestId: entry.proof.requestId, sessionId: entry.sessionId });
            if (current?.mode !== 'os-prepared-proof' || current.grantId !== entry.proof.grantId
              || current.permissionRequestId !== entry.proof.permissionRequestId
              || current.planDigest !== entry.proof.planDigest || current.scopeSignature !== entry.proof.scopeSignature
              || current.environmentEvidenceDigest !== entry.environmentEvidenceDigest
              || current.expiresAt !== entry.proof.expiresAt) throw new Error('os-runner-authorization-changed-before-spawn');
          },
        });
      });
      const processPromise = spawnPromise.then(async (process) => {
        if (!process || typeof process.wait !== 'function' || typeof process.kill !== 'function') {
          throw new Error('os-runner-process-handle-invalid');
        }
        attachProcess(entry, process);
        if (entry.expired || entry.cancelRequested || entry.closed || signal?.aborted || Date.now() >= entry.authorizationDeadline) {
          entry.expired ||= Date.now() >= entry.authorizationDeadline;
          await requestStop(entry, entry.expired ? 'timed_out' : 'cancelled');
          return null;
        }
        return process;
      }, (error) => {
        entry.state = entry.spawnInvoked ? 'unknown' : 'terminal';
        entry.result = entry.spawnInvoked
          ? { status: 'unknown', error: 'os-runner-start-outcome-unknown' }
          : { status: entry.expired ? 'timed_out' : 'cancelled', error: entry.expired ? 'os-runner-authorization-expired' : 'os-runner-cancelled-before-start' };
        clearExpiryTimer(entry);
        throw error;
      });
      entry.starting = processPromise;
      let process;
      try {
        const outcome = await Promise.race([processPromise.then((value) => ({ process: value })), entry.stopSignal.then((status) => ({ stopped: status }))]);
        if (outcome.stopped) throw new Error(outcome.stopped === 'timed_out' ? 'os-runner-authorization-expired' : 'os-runner-cancelled-before-start');
        process = outcome.process;
      }
      catch (error) {
        if (entry.expired) throw new Error('os-runner-authorization-expired', { cause: error });
        if (entry.result?.status === 'unknown') throw new Error('os-runner-start-outcome-unknown', { cause: error });
        throw error;
      }
      entry.starting = null;
      if (!process) {
        if (entry.expired) throw new Error('os-runner-authorization-expired');
        if (entry.result?.status === 'cancelled') return { accepted: true };
        entry.state = 'unknown';
        throw new Error('os-runner-process-handle-invalid');
      }
      const appliedEnvironment = assertEnvironmentIdentity();
      if (entry.expired || entry.cancelRequested || entry.closed || Date.now() >= entry.authorizationDeadline) {
        entry.expired ||= Date.now() >= entry.authorizationDeadline;
        await requestStop(entry, entry.expired ? 'timed_out' : 'cancelled');
        throw new Error(entry.expired ? 'os-runner-authorization-expired' : 'os-runner-cancelled-before-start');
      }
      if (entry.cancelRequested || entry.closed || signal?.aborted) {
        await requestStop(entry, 'cancelled');
        throw new Error('os-runner-cancelled-before-start');
      }
      entry.appliedEvidence = Object.freeze({ kind: 'native_os_isolation', enforcementLayer: 'fixed_sdk_spawn_contract',
        evidenceLevel: 'request-bound-sdk-contract',
        hostPlatform, runnerId: OS_RUNNER_ID, grantId: entry.proof.grantId, handoffId: entry.proof.handoffId,
        requestId: entry.proof.requestId, sessionId, permissionRequestId: entry.proof.permissionRequestId,
        promptIntentId: promptProof.intentId, promptIntentAt: promptProof.intentAt,
        scopeSignature: entry.proof.scopeSignature, backendId: appliedEnvironment.backendId,
        backendVersion: appliedEnvironment.backendVersion, sdkVersion: appliedEnvironment.sdkVersion,
        nativeBinarySha256: appliedEnvironment.nativeBinarySha256, hostOsVersion: appliedEnvironment.hostOsVersion,
        expiresAt: entry.proof.expiresAt, receiptExpiresAt: appliedEnvironment.receiptExpiresAt,
        environmentEvidenceDigest: entry.environmentEvidenceDigest, taskInstanceId: randomUUID(),
        ...(Number.isSafeInteger(process.id) && process.id >= 0 ? { nativeProcessId: process.id } : {}),
        policySignature: OS_RUNNER_POLICY_SIGNATURE, planDigest: entry.plan.planDigest,
        minimumOsVersion: appliedEnvironment.minimumOsVersion });
      entry.state = 'running';
      const normalResult = Promise.all([
        bounded(entry.waitPromise, PROCESS_WAIT_MS),
        bounded(entry.stdoutCapture, PROCESS_WAIT_MS),
        bounded(entry.stderrCapture, PROCESS_WAIT_MS),
      ]).then(async ([waited, stdout, stderr]) => {
        if (entry.cancelRequested || entry.closed || entry.expired || Date.now() >= entry.authorizationDeadline) {
          await requestStop(entry, entry.expired || Date.now() >= entry.authorizationDeadline ? 'timed_out' : 'cancelled');
          return entry.result;
        }
        if (!waited.settled || waited.error || !stdout.settled || stdout.error || !stderr.settled || stderr.error) {
          await requestStop(entry, 'unknown');
          return entry.result;
        }
        const result = waited.value?.value;
        if (!result || (!Number.isInteger(result.exitCode) && result.timedOut !== true)) {
          await requestStop(entry, 'unknown');
          return entry.result;
        }
        entry.result = { status: result?.timedOut ? 'timed_out' : result?.exitCode === 0 ? 'completed' : 'failed',
          exitCode: result?.exitCode ?? null, stdout: localOutput(entry.stdoutChunks, entry.stdoutChunks?.truncated === true),
          stderr: localOutput(entry.stderrChunks, entry.stderrChunks?.truncated === true), warnings: [...(process.warnings ?? [])],
          appliedEvidence: entry.appliedEvidence };
        entry.state = 'terminal';
        try { process.dispose?.(); } catch {}
        clearExpiryTimer(entry);
        return persistLocalReceipt(entry).then(() => entry.result);
      });
      entry.resultPromise = Promise.race([
        normalResult,
        entry.stopSignal.then(() => entry.stopPromise).then(() => entry.result),
      ]);
      if (signal) entry.resultPromise.finally(() => signal.removeEventListener('abort', abort));
      accepted = true;
      return { accepted: true, appliedEvidence: entry.appliedEvidence };
      } catch (error) {
        if (!entry.result) {
          if (entry.process) await requestStop(entry, 'unknown');
          else {
            entry.state = 'unknown';
            entry.result = { status: 'unknown', error: 'os-runner-start-outcome-unknown' };
            clearExpiryTimer(entry);
          }
        }
        await persistLocalReceipt(entry);
        throw error;
      } finally {
        if (signal && !accepted) signal.removeEventListener('abort', abort);
        entry.resolveStartup?.();
        entry.resolveStartup = null;
      }
    },
    async *follow({ address, requestId } = {}, signal) {
      const sessionId = address?.sessionId;
      const entry = sessions.get(sessionId);
      if (!entry) throw new Error('os-runner-session-unavailable');
      if (entry.proof.requestId !== requestId) throw new Error('os-runner-request-binding-invalid');
      if (signal?.aborted) return;
      await entry.startup;
      if (signal?.aborted) return;
      if (entry.resultPromise) await entry.resultPromise;
      if (signal?.aborted || !entry.result || ['unknown', 'cancelled'].includes(entry.result.status)) return;
      const turn = randomUUID();
      const summary = JSON.stringify({ version: 1, summary: JSON.stringify({
        status: entry.result.status, exitCode: entry.result.exitCode ?? null, receiptId: entry.result.receiptId ?? null,
      }), metrics: [] });
      const reason = entry.result.status === 'completed' ? { kind: 'completed' }
        : entry.result.status === 'timed_out' ? { kind: 'timeout', error: { code: 'OS_COMMAND_TIMEOUT' } }
          : { kind: 'failed', error: { code: 'OS_COMMAND_EXIT' } };
      const events = [
        { seq: 1, type: 'turn/start', data: { turn } },
        { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: requestId }, message: { content: [] } } },
        { seq: 3, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: summary }] } } },
        { seq: 4, type: 'turn/end', data: { turn, reason } },
      ];
      for (const event of events) {
        if (signal?.aborted) return;
        yield { type: 'event', event };
      }
    },
    async page() { return { records: [], hasMore: false }; },
    async cancel({ sessionId, requestId } = {}) {
      const entry = sessions.get(sessionId);
      if (!entry || entry.proof.requestId !== requestId) return { status: 'unknown' };
      const result = await requestStop(entry, 'cancelled');
      return { status: result?.status ?? 'unknown',
        stopped: result?.status === 'cancelled', evidence: entry.appliedEvidence ?? null };
    },
    async close() {
      await Promise.allSettled([...sessions.values()].map(async (entry) => {
        entry.closed = true;
        if (entry.state === 'terminal' && entry.result) return;
        await requestStop(entry, 'cancelled');
      }));
    },
  });
}
