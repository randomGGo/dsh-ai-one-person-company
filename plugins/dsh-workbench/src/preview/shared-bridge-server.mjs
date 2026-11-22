import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { SHARED_BRIDGE_METHODS } from './shared-bridge-methods.mjs';

const HOST_UNAVAILABLE = 'DSH 未连接。请打开 DSH 后刷新页面。';
const ACTION_FAILED = 'DSH 操作失败，请检查 DSH 状态后重试。';

export function parseSharedPreviewConfig(raw) {
  const value = JSON.parse(raw);
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(value).length !== 1 || typeof value.stateDir !== 'string' || !path.isAbsolute(value.stateDir)) {
    throw new Error('invalid-shared-preview-config');
  }
  return { stateDir: value.stateDir };
}

function requestHost(port, token, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      hostname: '127.0.0.1', port, path: payload.method === 'importOfflineUpdatePackage' ? '/workbench/update-package' : '/workbench', method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: payload.method === 'importOfflineUpdatePackage' ? 120000 : 20000,
    }, (res) => {
      let response = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        response += chunk;
        if (response.length > 12 * 1024 * 1024) req.destroy(new Error('response-too-large'));
      });
      res.on('end', () => {
        try {
          const result = JSON.parse(response);
          if (res.statusCode === 400 && result?.ok === false) return reject(new Error('host-action-failed'));
          if (res.statusCode !== 200) return reject(new Error('host-unavailable'));
          if (!result || result.ok !== true || !Object.hasOwn(result, 'value')) return reject(new Error('host-action-failed'));
          resolve(result.value);
        } catch {
          reject(new Error('host-unavailable'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('host-timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

export function createSharedBridgeApi({ stateDir, configError = false, logger = null }) {
  return {
    async callFromSameOriginPreview(method, args) {
      if (!SHARED_BRIDGE_METHODS.includes(method)) throw new Error('method-not-allowed');
      if (!Array.isArray(args) || args.length > 2 || (method === 'importOfflineUpdatePackage' && args.length !== 1)) throw new Error('invalid-arguments');
      if (configError || !stateDir) throw new Error(HOST_UNAVAILABLE);
      try {
        const descriptorPath = path.join(stateDir, 'browser-bridge.json');
        const descriptor = JSON.parse(await fs.readFile(descriptorPath, 'utf8'));
        if (!descriptor || Array.isArray(descriptor) || typeof descriptor !== 'object'
          || !Number.isInteger(descriptor.port) || descriptor.port < 1 || descriptor.port > 65535
          || typeof descriptor.token !== 'string' || descriptor.token.length < 32 || descriptor.token.length > 256) {
          throw new Error('invalid-bridge-descriptor');
        }
        return await requestHost(descriptor.port, descriptor.token, { method, args });
      } catch (error) {
        logger?.warn?.('[dsh-workbench] Shared DSH bridge request failed');
        throw new Error(error?.message === 'host-action-failed' ? ACTION_FAILED : HOST_UNAVAILABLE);
      }
    },
  };
}
