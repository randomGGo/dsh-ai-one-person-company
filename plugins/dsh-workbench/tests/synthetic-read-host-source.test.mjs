import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { SyntheticReadBroker, SYNTHETIC_READ_CONTENTS, SYNTHETIC_READ_PROJECT, SYNTHETIC_READ_RESOURCES, SYNTHETIC_READ_TTL_MS } from '../src/shared/synthetic-read-grant.mjs';

const stores = [];
const evidence = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../work/dsh-b01-trusted-source');
const fixtures = path.join(evidence, 'fixtures');
const ps7 = process.env.DSH_WORKBENCH_SYNTHETIC_PWSH;
const win32IntegrationEnabled = process.platform === 'win32' && typeof ps7 === 'string' && path.isAbsolute(ps7)
  && fs.existsSync(ps7) && fs.existsSync(path.join(evidence, 'trusted-read-win32.ps1'));
const openStore = (syntheticReadSource) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-synthetic-read-host-'));
  const store = new WorkbenchStore(stateDir, { syntheticReadSource });
  stores.push({ store, stateDir });
  return store;
};
const inputFor = (grant, resourceId = SYNTHETIC_READ_RESOURCES[0].id) => ({
  grantId: grant.grantId, projectId: SYNTHETIC_READ_PROJECT.id, resourceId, action: 'read',
});
const bytesFor = (resourceId) => Buffer.from(SYNTHETIC_READ_CONTENTS[resourceId], 'utf8');

afterEach(() => {
  for (const { store, stateDir } of stores.splice(0)) {
    if (!store.closed) store.close();
    const stat = fs.lstatSync(stateDir);
    if (stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(stateDir) === stateDir) {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

describe('Host synthetic trusted reader seam', () => {
  it('keeps the default synchronous broker path and invokes the injected reader only after grant validation', async () => {
    let calls = 0; let observedSignal;
    const store = openStore({ read: (resourceId, options = {}) => { calls += 1; observedSignal = options.signal; return bytesFor(resourceId); } });
    const grant = store.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
    const accepted = await store.readSyntheticResource(inputFor(grant));
    expect(accepted.content).toBe(SYNTHETIC_READ_CONTENTS[SYNTHETIC_READ_RESOURCES[0].id]);
    expect(accepted.contentSha256).toBe(createHash('sha256').update(bytesFor(accepted.resourceId)).digest('hex'));
    expect(calls).toBe(1);
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal.aborted).toBe(false);
    expect(store.syntheticReadBroker.current.expiryTimer).not.toBeNull();
    expect(() => store.readSyntheticResource({ ...inputFor(grant), path: 'secret-path' })).toThrow('invalid-synthetic-read-input');
    expect(calls).toBe(1);
    const defaultStore = openStore(null);
    const defaultGrant = defaultStore.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
    expect(defaultStore.readSyntheticResource(inputFor(defaultGrant))).not.toBeInstanceOf(Promise);
    expect(defaultStore.syntheticReadBroker.current.expiryTimer).toBeNull();
    const legacyStore = openStore({ read: (resourceId) => bytesFor(resourceId) });
    const legacyGrant = legacyStore.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
    expect((await legacyStore.readSyntheticResource(inputFor(legacyGrant))).content).toBe(SYNTHETIC_READ_CONTENTS[SYNTHETIC_READ_RESOURCES[0].id]);
  });

  it.each(['expired', 'revoked', 'replaced', 'closed'])('aborts a pending source and rejects when its grant becomes %s', async (change) => {
    let resolveRead; let observedSignal; let onReadStart;
    const entered = new Promise((resolve) => { onReadStart = resolve; });
    let calls = 0;
    const store = openStore({ read: (resourceId, { signal } = {}) => { calls += 1; observedSignal = signal; onReadStart(); return new Promise((resolve) => { resolveRead = () => resolve(bytesFor(resourceId)); }); } });
    const grant = store.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
    const read = store.readSyntheticResource(inputFor(grant));
    await entered;
    if (change === 'expired') { store.syntheticReadBroker.monotonicNow = () => Number.MAX_SAFE_INTEGER; store.syntheticReadBroker.getMetadata(); }
    if (change === 'revoked') store.syntheticReadBroker.revoke({ grantId: grant.grantId });
    if (change === 'replaced') store.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[1].id] });
    if (change === 'closed') store.close();
    const codes = { expired: 'synthetic-read-grant-expired', revoked: 'synthetic-read-grant-revoked', replaced: 'synthetic-read-grant-stale', closed: 'synthetic-read-session-expired' };
    await expect(read).rejects.toThrow(codes[change]);
    expect(observedSignal.aborted).toBe(true);
    expect(observedSignal.reason.message).toBe(codes[change]);
    expect(calls).toBe(1);
    resolveRead();
  });

  it('returns promptly on revocation even when a trusted source ignores AbortSignal', async () => {
    let resolveRead; let observedSignal; let onReadStart;
    const entered = new Promise((resolve) => { onReadStart = resolve; });
    const store = openStore({ read: (resourceId, options = {}) => { observedSignal = options.signal; onReadStart(); return new Promise((resolve) => { resolveRead = () => resolve(bytesFor(resourceId)); }); } });
    const grant = store.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
    const read = store.readSyntheticResource(inputFor(grant));
    await entered;
    store.syntheticReadBroker.revoke({ grantId: grant.grantId });
    await expect(read).rejects.toThrow('synthetic-read-grant-revoked');
    expect(observedSignal.aborted).toBe(true);
    resolveRead();
  });

  it('re-arms the lazy expiry timer when its callback runs before monotonic expiry', async () => {
    vi.useFakeTimers();
    let monotonicNow = 50;
    const broker = new SyntheticReadBroker({ monotonicNow: () => monotonicNow });
    try {
      const grant = broker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
      const signal = broker.readSignal(inputFor(grant));
      await vi.advanceTimersByTimeAsync(SYNTHETIC_READ_TTL_MS);
      expect(signal.aborted).toBe(false);
      expect(broker.current.expiryTimer).not.toBeNull();
      monotonicNow += SYNTHETIC_READ_TTL_MS;
      await vi.advanceTimersByTimeAsync(SYNTHETIC_READ_TTL_MS);
      expect(signal.aborted).toBe(true);
      expect(signal.reason.message).toBe('synthetic-read-grant-expired');
      expect(broker.getMetadata().grant.status).toBe('expired');
    } finally {
      broker.close();
      vi.useRealTimers();
    }
  });

  it('keeps revocation authoritative if a source synchronously revokes then throws', async () => {
    let store; let grant;
    store = openStore({ read: () => { store.syntheticReadBroker.revoke({ grantId: grant.grantId }); throw new Error('untrusted source details'); } });
    grant = store.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
    await expect(store.readSyntheticResource(inputFor(grant))).rejects.toThrow('synthetic-read-grant-revoked');
  });

  it('rejects unsafe bytes and reader failures with a fixed error and no source details', async () => {
    for (const source of [
      { read: () => Buffer.from('wrong content with secret-path') },
      { read: () => { throw new Error('secret-path credential body'); } },
      { read: () => Promise.reject(new Error('secret-path credential body')) },
      { read: () => Object.defineProperty({}, 'then', { get() { throw new Error('secret-path then getter'); } }) },
    ]) {
      const store = openStore(source);
      const grant = store.syntheticReadBroker.issue({ resourceIds: [SYNTHETIC_READ_RESOURCES[0].id] });
      const error = await Promise.resolve(store.readSyntheticResource(inputFor(grant))).then(() => null, (reason) => reason);
      expect(error.message).toBe('synthetic-read-source-untrusted');
      expect(error.cause).toBeUndefined();
    }
  });

  it.runIf(win32IntegrationEnabled)('reads and revalidates the Host grant through a same-handle Win32 reader and rejects same-path identity replacement', async () => {
    const expectedFixtures = path.resolve(evidence, 'fixtures');
    const fixtureStat = fs.lstatSync(expectedFixtures);
    if (!fixtureStat.isDirectory() || fixtureStat.isSymbolicLink() || fs.realpathSync(expectedFixtures) !== expectedFixtures) {
      throw new Error('synthetic-fixture-root-untrusted');
    }
    const runId = randomUUID();
    const runDir = path.join(expectedFixtures, runId);
    fs.mkdirSync(runDir);
    const parent = path.join(runDir, 'parent');
    const root = path.join(parent, 'synthetic-project');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'synthetic-read-file-1.md'), SYNTHETIC_READ_CONTENTS[SYNTHETIC_READ_RESOURCES[0].id], 'utf8');
    fs.writeFileSync(path.join(root, 'synthetic-read-file-2.md'), SYNTHETIC_READ_CONTENTS[SYNTHETIC_READ_RESOURCES[1].id], 'utf8');
    const runs = [];
    let harnessError = null;
    try {
      const store = openStore({
        read: (resourceId) => {
          const scenario = resourceId === SYNTHETIC_READ_RESOURCES[0].id ? 'first' : 'second';
          try {
            const stdout = execFileSync(ps7, [
              '-NoProfile', '-NonInteractive', '-File', path.join(evidence, 'trusted-read-win32.ps1'),
              '-RunId', runId, '-Scenario', scenario,
            ], { cwd: evidence, windowsHide: true, shell: false, stdio: 'pipe', encoding: 'utf8', timeout: 30000 });
            const result = JSON.parse(stdout.trim());
            runs.push({ scenario, decision: result.decision, bodyBytes: result.bodyBytes, sha256: createHash('sha256').update(Buffer.from(result.bytes, 'base64')).digest('hex') });
            return Buffer.from(result.bytes, 'base64');
          } catch (error) {
            harnessError = { status: error.status ?? null, stderr: error.stderr?.toString() ?? '' };
            throw error;
          }
        },
      });
      const grant = store.syntheticReadBroker.issue({ resourceIds: SYNTHETIC_READ_RESOURCES.map(({ id }) => id) });
      const accepted = await store.readSyntheticResource(inputFor(grant, SYNTHETIC_READ_RESOURCES[0].id));
      expect(accepted.content).toBe(SYNTHETIC_READ_CONTENTS[SYNTHETIC_READ_RESOURCES[0].id]);
      expect(accepted.contentSha256).toBe(createHash('sha256').update(accepted.content, 'utf8').digest('hex'));
      await expect(store.readSyntheticResource(inputFor(grant, SYNTHETIC_READ_RESOURCES[1].id))).rejects.toThrow('synthetic-read-source-untrusted');
      expect(runs).toEqual([
        expect.objectContaining({ scenario: 'first', decision: 'accepted-same-verified-handle', bodyBytes: Buffer.byteLength(SYNTHETIC_READ_CONTENTS[SYNTHETIC_READ_RESOURCES[0].id]), sha256: createHash('sha256').update(SYNTHETIC_READ_CONTENTS[SYNTHETIC_READ_RESOURCES[0].id], 'utf8').digest('hex') }),
        expect.objectContaining({ scenario: 'second', decision: 'leaf-registered-id-mismatch', bodyBytes: 0, sha256: createHash('sha256').update(Buffer.alloc(0)).digest('hex') }),
      ]);
    } finally {
      fs.writeFileSync(path.join(evidence, 'win32-roundtrip.json'), JSON.stringify({ runs, harnessError, childProcess: 'Node execFileSync -> DSH_WORKBENCH_SYNTHETIC_PWSH; windowsHide=true; shell=false; stdio=pipe', fixtureRunId: runId }, null, 2) + '\n');
      const runStat = fs.lstatSync(runDir);
      if (runStat.isDirectory() && !runStat.isSymbolicLink() && fs.realpathSync(runDir) === runDir) fs.rmSync(runDir, { recursive: true, force: true });
    }
  }, 20000);

});
