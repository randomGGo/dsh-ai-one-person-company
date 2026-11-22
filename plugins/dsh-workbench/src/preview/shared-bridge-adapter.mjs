import { SHARED_BRIDGE_METHODS } from './shared-bridge-methods.mjs';

const METHODS = new Set(SHARED_BRIDGE_METHODS);

export function createSharedBridgeAdapter() {
  return new Proxy({}, {
    get(_target, property) {
      if (property === 'sharedBridge') return true;
      if (typeof property !== 'string' || !METHODS.has(property)) return undefined;
      return async (...args) => {
        const response = await fetch(`/__preview-api/${property}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `DSH bridge unavailable (${response.status})`);
        if (property === 'listMetricHistory') return result.value?.items ?? [];
        return result.value;
      };
    },
  });
}
