import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { stableJson, digestReviewResult } from '../src/host/review-verification.mjs';
import { modelTrialDigest } from '../src/host/dsh-model-trial-cost-proof.mjs';
import { stableJsonString } from '../src/shared/stable-json.mjs';

describe('shared stable JSON', () => {
  it('preserves the review canonicalization export, sorted keys, array order, and serialized digests', () => {
    const value = { z: [{ b: 2, a: 1 }, null], a: { y: true, x: 'text' } };
    const canonical = { a: { x: 'text', y: true }, z: [{ a: 1, b: 2 }, null] };
    const json = '{"a":{"x":"text","y":true},"z":[{"a":1,"b":2},null]}';

    expect(stableJson(value)).toEqual(canonical);
    expect(stableJsonString(value)).toBe(json);
    expect(stableJsonString(value)).toBe(JSON.stringify(stableJson(value)));
    expect(digestReviewResult('handoff-a', 'session-a', value)).toBe(createHash('sha256')
      .update(JSON.stringify({ handoffId: 'handoff-a', sessionId: 'session-a', result: canonical }), 'utf8').digest('hex'));
    expect(modelTrialDigest(value)).toBe(createHash('sha256').update(json, 'utf8').digest('hex'));
  });

  it('preserves legacy digest bytes for integer keys, inherited names, and nested result data', () => {
    const value = JSON.parse('{"密":[{"z":1e30,"a":"\\ud800"},-0],"10":false,"2":true,"__proto__":{"z":1,"a":2},"toString":"own","constructor":null}');
    const json = '{"2":true,"10":false,"__proto__":{"a":2,"z":1},"constructor":null,"toString":"own","密":[{"a":"\\ud800","z":1e+30},0]}';
    const normalized = stableJson(value);

    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(normalized, '__proto__')).toEqual({
      value: { a: 2, z: 1 }, enumerable: true, writable: true, configurable: true,
    });
    expect(stableJsonString(value)).toBe(json);
    const payload = `{"handoffId":"handoff-a","sessionId":"session-a","result":${json}}`;
    expect(digestReviewResult('handoff-a', 'session-a', value)).toBe(createHash('sha256').update(payload).digest('hex'));
  });
});
