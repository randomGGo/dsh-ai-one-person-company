import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const workbenchBuiltAt = new Date().toISOString();
const githubTrial = process.env.DSH_WORKBENCH_GITHUB_TRIAL === '1';
const operationsTrial = process.env.DSH_WORKBENCH_OPERATIONS_TRIAL === '1';
const isolatedTrial = githubTrial || operationsTrial;
const sharedPreviewMarker = path.resolve(root, '../..', '.work', 'dsh-shared-preview.json');
// Vite constructs the replacement server before closing the old one.
const previewLifecycles = [];
export default defineConfig({
  root,
  ...(isolatedTrial ? { cacheDir: path.resolve(root, '../..', '.work', 'github-trial-vite-cache') } : {}),
  define: {
    __WORKBENCH_BUILT_AT__: JSON.stringify(workbenchBuiltAt),
  },
  plugins: [react(), {
    name: 'dsh-workbench-preview-sqlite',
    async configureServer(server) {
      const sharedPreview = !isolatedTrial && Number(server.config.server.port) === 4317 && fs.existsSync(sharedPreviewMarker);
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== '/__preview-api/mode') return next();
        if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end('method-not-allowed'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ shared: sharedPreview, ...(githubTrial ? { githubTrial: true } : {}), ...(operationsTrial ? { operationsTrial: true } : {}) }));
      });
      if (sharedPreview) {
        let configError = false;
        const [{ createSharedBridgeApi }, { previewApiMiddleware }] = await Promise.all([
          import('./src/preview/shared-bridge-server.mjs'),
          server.ssrLoadModule('/src/preview/api.mjs'),
        ]);
        try {
          const { parseSharedPreviewConfig } = await import('./src/preview/shared-bridge-server.mjs');
          const config = parseSharedPreviewConfig(fs.readFileSync(sharedPreviewMarker, 'utf8'));
          server.middlewares.use(previewApiMiddleware(createSharedBridgeApi({ stateDir: config.stateDir, logger: server.config.logger })));
        } catch {
          configError = true;
          server.config.logger.error('[dsh-workbench] Shared preview configuration is invalid');
          server.middlewares.use(previewApiMiddleware(createSharedBridgeApi({ stateDir: null, configError, logger: server.config.logger })));
        }
        return;
      }
      const [{ WorkbenchStore }, { createPreviewApi, previewApiMiddleware }, { createFixtureAdapter }, { createArchiveWorkspace }, { createPreviewArchiveSummaryRunner }, { createConfiguredLocalAssistant }, { createDouyinBrowserReader }, { createNativeArchiveMaintenanceWriter }] = await Promise.all([
        server.ssrLoadModule('/src/host/store.mjs'),
        server.ssrLoadModule('/src/preview/api.mjs'),
        server.ssrLoadModule('/src/preview/fixture.mjs'),
        server.ssrLoadModule('/src/host/archive-workspace.mjs'),
        server.ssrLoadModule('/src/preview/archive-summary-runner.mjs'),
        server.ssrLoadModule('/src/preview/adapters/ollama-local.mjs'),
        server.ssrLoadModule('/src/preview/douyin-browser.mjs'),
        server.ssrLoadModule('/src/host/native-archive-writer.mjs'),
      ]);
      const previewDir = path.resolve(root, '../..', '.work');
      const suffix = server.config.server.port === 4317 ? '' : `-${server.config.server.port}`;
      const projectPilot = server.config.server.port === 4399 && process.env.DSH_WORKBENCH_PROJECT_PILOT === '1';
      const stateDir = path.join(previewDir, `dsh-web-preview-data${suffix}`);
      let modelAdapter = null;
      let modelConfigError = null;
      if (!projectPilot && !isolatedTrial) {
        try { modelAdapter = createConfiguredLocalAssistant(); }
        catch (error) { modelConfigError = error.message; }
      }
      let resolveClosed;
      let rejectClosed;
      const closed = new Promise((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject; });
      void closed.catch(() => {});
      const lifecycle = { closing: false, apiPromise: null, closePromise: null, closed, resolveClosed, rejectClosed, previous: previewLifecycles.at(-1) ?? null, logger: server.config.logger };
      previewLifecycles.push(lifecycle);
      server.httpServer?.once('close', () => { lifecycle.closing = true; });
      const getApi = () => lifecycle.apiPromise ??= (async () => {
        if (lifecycle.previous) await lifecycle.previous.closed;
        if (lifecycle.closing) throw new Error('preview-server-closing');
        const api = await createPreviewApi({
          WorkbenchStore, fixtureFactory: createFixtureAdapter,
          modelAdapter, modelConfigError,
          archiveWorkspaceFactory: isolatedTrial ? undefined : ({ store, stateDir: currentState }) => createArchiveWorkspace({ store, stateDir: currentState, servedRoot: root, discoveryRoots: [path.resolve(root, '../../..', 'AI协作档案')] }),
          archiveSummaryRunnerFactory: projectPilot || isolatedTrial ? undefined : createPreviewArchiveSummaryRunner,
          douyinObservationReader: projectPilot || isolatedTrial ? null : createDouyinBrowserReader({ stateDir }),
          localTextExecutionEnv: isolatedTrial ? {} : process.env,
          archiveWriterFactory: !projectPilot && !isolatedTrial && process.platform === 'win32'
            ? ({ store, archiveWorkspace }) => createNativeArchiveMaintenanceWriter({ store, archiveWorkspace })
            : null,
          projectPilot,
          operationsTrial,
          stateDir,
        });
        return { api, middleware: previewApiMiddleware(api) };
      })();
      const reportInitializationFailure = () => {
        if (!lifecycle.failureLogged) {
          lifecycle.failureLogged = true;
          server.config.logger.error('[dsh-workbench] Preview API initialization failed');
        }
      };
      server.httpServer?.once('listening', () => { void getApi().catch(reportInitializationFailure); });
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/__preview-api/')) return next();
        const unavailable = () => { res.statusCode = 503; res.end('Preview server is shutting down'); };
        if (lifecycle.closing) return unavailable();
        getApi().then(({ middleware }) => {
          if (lifecycle.closing) return unavailable();
          middleware(req, res, next);
        }).catch(() => {
          reportInitializationFailure();
          if (!res.destroyed && !res.writableEnded) { res.statusCode = 503; res.end('Preview API unavailable'); }
        });
      });
    },
    closeBundle: {
      async handler() {
        if (this.environment?.name !== 'client') return;
        const lifecycle = previewLifecycles.shift();
        if (!lifecycle) return;
        lifecycle.closePromise = (async () => {
          lifecycle.closing = true;
          try {
            if (lifecycle.apiPromise) await (await lifecycle.apiPromise).api.close();
            lifecycle.resolveClosed();
          }
          catch {
            lifecycle.logger.error('[dsh-workbench] Preview API shutdown failed');
            const error = new Error('preview-api-shutdown-failed');
            lifecycle.rejectClosed(error);
            throw error;
          }
        })();
        return lifecycle.closePromise;
      },
    },
  }],
  resolve: { alias: { react: path.resolve(root, '../../node_modules/react'), 'react-dom': path.resolve(root, '../../node_modules/react-dom') } },
  server: {
    host: '127.0.0.1', port: 4317, strictPort: true,
    fs: {
      strict: true,
      allow: [root, path.resolve(root, '../../src/main'), path.resolve(root, '../../node_modules')],
      deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/*.md', '**/*.sqlite', '**/*.sqlite-*', '**/*.sqlite3', '**/*.sqlite3-*', '**/*.db', '**/*.db-*', '**/agent-profiles/**', '**/workbench-agent-instructions/**', '**/.work/**', '**/work/**'],
    },
  },
  build: { outDir: path.resolve(root, 'preview-dist'), emptyOutDir: true },
});
