import https from 'node:https';
import { describe, expect, it, vi } from 'vitest';
import { createPinnedAddressLookup } from '../src/host/public-skill-catalog.mjs';

describe('public skill pinned HTTPS lookup', () => {
  it('returns Node https all:true records without resolving the host again', async () => {
    const lookup = createPinnedAddressLookup({ address: '127.0.0.1', family: 4 });
    const error = await new Promise((resolve) => {
      const request = https.request({
        hostname: 'localhost', port: 1, path: '/', method: 'GET', agent: false, lookup,
      }, () => resolve(null));
      request.once('error', resolve);
      request.end();
    });

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('ECONNREFUSED');
  });

  it('keeps the standard lookup callback shape when all is false', () => {
    const callback = vi.fn();
    const address = { address: '185.199.108.133', family: 4 };

    createPinnedAddressLookup(address)('raw.githubusercontent.com', { all: false }, callback);

    expect(callback).toHaveBeenCalledWith(null, address.address, address.family);
  });
});
