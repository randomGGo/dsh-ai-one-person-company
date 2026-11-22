import { resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import type { Plugin } from 'vite';

// 开发模式需要 Vite 的内联刷新脚本与 HMR WebSocket；构建产物仍使用 index.html 中的严格 CSP。
// 注意：img-src 在两种模式下都不放行 file:，正文图片只能由主进程校验后以 data: 返回。
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'";

const devCspPlugin: Plugin = {
  name: 'aiwb-dev-csp',
  apply: 'serve',
  transformIndexHtml(html) {
    return html.replace(/content="default-src[^"]*"/, `content="${DEV_CSP}"`);
  },
};

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve('src/main/index.ts') },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
      },
    },
  },
  renderer: {
    root: 'src/renderer',
    plugins: [react(), devCspPlugin],
    build: {
      rollupOptions: {
        input: { index: resolve('src/renderer/index.html') },
      },
    },
  },
});
