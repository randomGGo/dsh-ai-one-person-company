import { describe, expect, it } from 'vitest';
import { compareVersions, stableNoticeFitsPackage, validStableNoticeVersion, validVersion } from '../src/shared/release-source.mjs';

describe('release version metadata', () => {
  it('accepts stable versions only when they are valid release versions', () => {
    expect(validStableNoticeVersion('0.1.75')).toBe(true);
    expect(validStableNoticeVersion('0.1.76-rc.1')).toBe(false);
    expect(validStableNoticeVersion('0.1.076')).toBe(false);
    expect(validVersion('0.1.76-rc.1')).toBe(true);
  });

  it('orders stable notices at or behind the package using SemVer precedence', () => {
    expect(compareVersions('0.1.75', '0.1.75')).toBe(0);
    expect(compareVersions('0.1.74', '0.1.75')).toBe(-1);
    expect(compareVersions('0.1.76', '0.1.75')).toBe(1);
    expect(compareVersions('0.1.75-rc.2', '0.1.75')).toBe(-1);
    expect(compareVersions('0.1.75-rc.10', '0.1.75-rc.2')).toBe(1);
  });

  it('allows a staged notice to lag the package but rejects an early or invalid notice', () => {
    expect(stableNoticeFitsPackage('0.1.74', '0.1.75')).toBe(true);
    expect(stableNoticeFitsPackage('0.1.75', '0.1.75')).toBe(true);
    expect(stableNoticeFitsPackage('0.1.76', '0.1.75')).toBe(false);
    expect(stableNoticeFitsPackage('0.1.76-rc.1', '0.1.75')).toBe(false);
    expect(stableNoticeFitsPackage('not-a-version', '0.1.75')).toBe(false);
  });
});
