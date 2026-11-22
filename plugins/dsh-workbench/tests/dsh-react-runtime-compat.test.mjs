import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { readAsarEntry } from '../scripts/asar-reader.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appAsar = process.env.DSH_APP_ASAR;
const edgePath = process.env.DSH_EDGE_PATH;
const frozenBundlePath = process.env.DSH_FROZEN_CLIENT_BUNDLE;
const runRecordPath = process.env.DSH_REACT_COMPAT_RUN_RECORD;
const frontendEntry = 'dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/index-BXV-oxvX.js';
const frontendSha256 = '0f3fc6b857e4f8bd4d69619ce1010240cdaaa443abf0826532a24ef8f6e32ef0';
const frozenBundleSha256 = '683f80cc68b83e36f4986f663d1038b0852055b5bde73b419ddf9ac21abf3b28';
const runtimeInputsConfigured = Boolean(appAsar && edgePath && frozenBundlePath);

function readLaunchedEdgeProcess(parentPid) {
  const script = `$p=Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid} AND Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*--remote-debugging-pipe*' } | Select-Object -First 1 ProcessId,ParentProcessId,CreationDate,CommandLine; $p | ConvertTo-Json -Compress`;
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true,
  }).trim();
  return output ? JSON.parse(output) : null;
}

async function waitForEdgeProcess(parentPid, expected, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const processInfo = readLaunchedEdgeProcess(parentPid);
    if (Boolean(processInfo) === expected) return processInfo;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return readLaunchedEdgeProcess(parentPid);
}

function requireSpan(source, marker, from = 0) {
  const offset = source.indexOf(marker, from);
  if (offset < 0 || source.indexOf(marker, offset + marker.length) >= 0) throw new Error(`host-react-module-marker-invalid:${marker.slice(0, 48)}`);
  return offset;
}

function hostRuntimeSources(source) {
  const reactStart = requireSpan(source, 'var l0={exports:{}},Te={};/**\n * @license React\n * react.production.min.js');
  const reactEndToken = 'var C=_2();';
  const reactEnd = source.indexOf(reactEndToken, reactStart);
  const schedulerStart = requireSpan(source, 'var u0={exports:{}},Dt={},d0={exports:{}},f0={};/**\n * @license React\n * scheduler.production.min.js');
  const domEnd = requireSpan(source, 'var Sn=I7();', schedulerStart);
  const clientStart = requireSpan(source, 'var Ql={},Lh;function vC()', domEnd);
  const clientEnd = requireSpan(source, 'var z7=vC();', clientStart);
  if (reactEnd < 0 || schedulerStart <= reactEnd || domEnd <= schedulerStart || clientEnd <= clientStart) {
    throw new Error('host-react-module-boundaries-invalid');
  }
  return {
    react: source.slice(reactStart, reactEnd + reactEndToken.length),
    reactDomAndScheduler: source.slice(schedulerStart, domEnd),
    reactClient: source.slice(clientStart, clientEnd),
    offsets: { reactStart, reactEnd: reactEnd + reactEndToken.length, schedulerStart, reactDomEnd: domEnd, reactClientStart: clientStart, reactClientEnd: clientEnd },
  };
}

async function bundleMobileSharingPreview() {
  const result = await build({
    entryPoints: [path.join(here, '../src/client/MobileSharingPreview.jsx')],
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    external: ['react'],
    write: false,
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

describe('DSH React runtime compatibility', () => {
  // Historical witness for the fixed RC5 ASAR and b68 frozen bundle; this is not a per-build acceptance check.
  it.skipIf(!runtimeInputsConfigured)('materializes the frozen client against Host React 18 and loads preview only after click', async () => {
    expect(path.isAbsolute(appAsar ?? '')).toBe(true);
    expect(fs.existsSync(edgePath ?? '')).toBe(true);
    expect(path.isAbsolute(frozenBundlePath ?? '')).toBe(true);
    expect(fs.existsSync(frozenBundlePath)).toBe(true);

    const hostFrontend = readAsarEntry(appAsar, frontendEntry);
    expect(createHash('sha256').update(hostFrontend).digest('hex')).toBe(frontendSha256);
    expect(hostFrontend.slice(51502, 51502 + 'version="18.3.1"'.length)).toBe('version="18.3.1"');
    const runtimeSources = hostRuntimeSources(hostFrontend);
    const frozenBundle = fs.readFileSync(frozenBundlePath, 'utf8');
    expect(createHash('sha256').update(frozenBundle).digest('hex')).toBe(frozenBundleSha256);
    expect(frozenBundle).toContain("window.__ModuleLoader__.load({");
    expect([...frozenBundle.matchAll(/require\(["']([^"']+)["']\)/g)].map((match) => match[1]).filter((value, index, all) => all.indexOf(value) === index))
      .toEqual(['react']);

    const tempRootValue = process.env.TEMP ?? process.env.TMP;
    if (!tempRootValue || !path.isAbsolute(tempRootValue)) throw new Error('headless-edge-temp-root-required');
    const tempRoot = path.resolve(tempRootValue);
    const profileDir = path.join(tempRoot, `dsh-react18-profile-${process.pid}`);
    if (fs.existsSync(profileDir)) throw new Error('headless-edge-profile-already-exists');
    const parentPid = process.pid;
    const launchStartedAt = new Date().toISOString();
    const runRecord = {
      browser: 'Microsoft Edge headless',
      parentPid,
      launchStartedAt,
      processInfo: null,
      profileDir,
      frozenBundleSha256,
      hostFrontendSha256: frontendSha256,
      hostModuleOffsets: runtimeSources.offsets,
    };
    const browserContext = await chromium.launchPersistentContext(profileDir, { executablePath: edgePath, headless: true });

    let page;
    try {
      runRecord.processInfo = await waitForEdgeProcess(parentPid, true);
      if (runRecordPath) fs.writeFileSync(runRecordPath, JSON.stringify(runRecord, null, 2));
      page = await browserContext.newPage();
      const externalRequests = [];
      page.on('request', (request) => {
        if (!request.url().startsWith('data:')) externalRequests.push(request.url());
      });
      await page.setContent('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
      await page.evaluate(({ react, reactDomAndScheduler, reactClient }) => {
        const runtime = new Function(`${react}\n${reactDomAndScheduler}\n${reactClient}\nreturn { React: C, ReactDOM: I7(), ReactClient: vC() };`)();
        window.__dshHostModules = { react: runtime.React };
        window.__dshHostRuntime = runtime;
        window.__dshRuntimeVersions = { react: runtime.React.version, reactDom: runtime.ReactDOM.version };
        window.__ModuleLoader__ = { load: (registration) => { window.__pluginRegistration = registration; } };
      }, runtimeSources);

      await page.addScriptTag({ path: frozenBundlePath });
      const loaded = await page.evaluate(() => {
        const registration = window.__pluginRegistration;
        if (registration?.id !== '@local/dsh-workbench') throw new Error('frozen-plugin-registration-missing');
        const plugin = registration.factory((specifier) => {
          if (specifier === 'react') return window.__dshHostModules.react;
          throw new Error(`unexpected-platform-require:${specifier}`);
        });
        return {
          inject: plugin.inject,
          hasApply: typeof plugin.apply === 'function',
          versions: window.__dshRuntimeVersions,
        };
      });
      expect(loaded).toEqual({ inject: ['remote', 'slots', 'layout'], hasApply: true,
        versions: { react: '18.3.1', reactDom: '18.3.1-next-f1338f8080-20240426' } });

      const componentBundle = await bundleMobileSharingPreview();
      await page.evaluate(({ componentBundle }) => {
        const module = { exports: {} };
        const require = (specifier) => {
          if (specifier === 'react') return window.__dshHostModules.react;
          throw new Error(`unexpected-component-require:${specifier}`);
        };
        new Function('require', 'module', 'exports', componentBundle)(require, module, module.exports);
        const payload = {
          mode: 'local-preview-only',
          snapshot: {
            schemaVersion: 1,
            asOf: '2026-11-16T04:00:00.000Z',
            asOfBasis: 'host-workspace-read',
            tasks: [{ agentName: 'Synthetic Agent', cardTitle: 'Synthetic card', status: 'running',
              sourceTimes: { createdAt: '2026-11-16T03:59:00.000Z' }, elapsedMilliseconds: 65000, usage: null }],
          },
          coverage: { limit: 100, hasMore: false },
        };
        window.__previewReadCount = 0;
        window.__managementReadCount = 0;
        window.__resolvePreview = null;
        const adapter = {
          getMobileSharingPreview() {
            window.__previewReadCount += 1;
            return new Promise((resolve) => { window.__resolvePreview = () => resolve(payload); });
          },
        };
        const runtime = window.__dshHostRuntime;
        window.__compatRoot = runtime.ReactClient.createRoot(document.getElementById('root'));
        window.__compatRoot.render(runtime.React.createElement(module.exports.MobileSharingPreview, { adapter }));
      }, { componentBundle });

      await page.getByRole('heading', { name: '任务快照' }).waitFor();
      expect(await page.evaluate(() => window.__previewReadCount)).toBe(0);
      await page.getByRole('button', { name: '读取本机快照' }).click();
      await page.getByRole('button', { name: '正在读取本机快照…' }).waitFor();
      expect(await page.evaluate(() => window.__previewReadCount)).toBe(1);
      await page.evaluate(() => window.__resolvePreview());
      await page.getByText('Synthetic Agent').waitFor();
      expect(externalRequests).toEqual([]);
      expect(await page.evaluate(() => window.__previewReadCount)).toBe(1);
    } finally {
      try {
        if (page) await page.evaluate(() => window.__compatRoot?.unmount());
      } finally {
        runRecord.closeRequestedAt = new Date().toISOString();
        try {
          await browserContext.close();
          runRecord.exitVerifiedAt = new Date().toISOString();
          runRecord.processAfterClose = await waitForEdgeProcess(parentPid, false);
        } finally {
          fs.rmSync(profileDir, { recursive: true, force: true });
          runRecord.profileRemoved = !fs.existsSync(profileDir);
          if (runRecordPath) fs.writeFileSync(runRecordPath, JSON.stringify(runRecord, null, 2));
        }
        expect(runRecord.processAfterClose).toBeNull();
        expect(runRecord.profileRemoved).toBe(true);
      }
    }
  }, 60_000);
});
