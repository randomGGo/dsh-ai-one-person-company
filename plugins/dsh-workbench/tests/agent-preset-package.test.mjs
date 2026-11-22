import { describe, expect, it } from 'vitest';

import { agentPresetFromProfile, parseAgentPresetPackage, validateAgentPreset } from '../src/shared/agent-preset.mjs';

function packageValue(overrides = {}) {
  return {
    schemaVersion: 1,
    type: 'agent-preset',
    profile: {
      name: '  Content analyst  ',
      description: 'Summarize supplied materials.',
      instructions: 'Use only provided evidence.',
      deliverables: 'A concise summary.',
      skills: ['source-review'],
      ...overrides,
    },
  };
}

describe('portable Agent preset package', () => {
  it('validates and copies a safe package, including an empty skill list', () => {
    const input = packageValue({ skills: [] });
    const result = validateAgentPreset(input);
    expect(result).toEqual({ valid: true, preset: {
      schemaVersion: 1, type: 'agent-preset', profile: {
        name: 'Content analyst', description: 'Summarize supplied materials.',
        instructions: 'Use only provided evidence.', deliverables: 'A concise summary.', skills: [],
      },
    } });
    expect(result.preset).not.toBe(input);
    expect(result.preset.profile).not.toBe(input.profile);
    expect(input.profile.name).toBe('  Content analyst  ');
  });

  it('rejects malformed JSON, unsupported versions and permission or identity fields', () => {
    expect(parseAgentPresetPackage('{broken')).toMatchObject({ valid: false, errors: expect.any(Array) });
    expect(validateAgentPreset(null).valid).toBe(false);
    expect(validateAgentPreset({ ...packageValue(), schemaVersion: 2 }).valid).toBe(false);
    expect(validateAgentPreset({ ...packageValue(), identity: { id: 'local-id' } }).valid).toBe(false);
    for (const field of ['session', 'credential', 'archiveGrants', 'cardIds', 'model', 'toolPermissions']) {
      expect(validateAgentPreset(packageValue({ [field]: 'synthetic' })).valid).toBe(false);
    }
  });

  it('accepts only plain data objects and rejects hidden keys without invoking accessors', () => {
    const nullPrototypePackage = Object.assign(Object.create(null), packageValue());
    nullPrototypePackage.profile = Object.assign(Object.create(null), nullPrototypePackage.profile);
    expect(validateAgentPreset(nullPrototypePackage).valid).toBe(true);
    const customPrototype = Object.assign(Object.create({ injected: true }), packageValue());
    expect(validateAgentPreset(customPrototype).valid).toBe(false);

    let getterCalled = false;
    const accessorPackage = packageValue();
    Object.defineProperty(accessorPackage, 'profile', { get() { getterCalled = true; return packageValue().profile; } });
    expect(validateAgentPreset(accessorPackage).valid).toBe(false);
    expect(getterCalled).toBe(false);

    const hidden = packageValue();
    Object.defineProperty(hidden, 'credential', { value: 'hidden-secret', enumerable: false });
    expect(validateAgentPreset(hidden).valid).toBe(false);
    const symbolKey = packageValue();
    symbolKey[Symbol('permission')] = true;
    expect(validateAgentPreset(symbolKey).valid).toBe(false);
    const hiddenProfileField = packageValue();
    Object.defineProperty(hiddenProfileField.profile, 'model', { value: 'private-model', enumerable: false });
    expect(validateAgentPreset(hiddenProfileField).valid).toBe(false);
  });

  it('accepts the existing text limits and rejects values beyond them', () => {
    const atLimit = validateAgentPreset({ schemaVersion: 1, type: 'agent-preset', profile: {
      name: ` ${'n'.repeat(80)} `,
      description: 'd'.repeat(600),
      instructions: 'i'.repeat(20000),
      deliverables: 'r'.repeat(2000),
      skills: ['s'.repeat(120)],
    } });
    expect(atLimit.valid).toBe(true);
    expect(validateAgentPreset(packageValue({ name: 'n'.repeat(81) })).valid).toBe(false);
    expect(validateAgentPreset(packageValue({ description: 'd'.repeat(601) })).valid).toBe(false);
    expect(validateAgentPreset(packageValue({ instructions: 'i'.repeat(20001) })).valid).toBe(false);
    expect(validateAgentPreset(packageValue({ instructions: '\0'.repeat(20000) })).valid).toBe(false);
    expect(validateAgentPreset(packageValue({ deliverables: 'r'.repeat(2001) })).valid).toBe(false);
    expect(validateAgentPreset(packageValue({ skills: ['s'.repeat(121)] })).valid).toBe(false);
    expect(validateAgentPreset(packageValue({ skills: Array(51).fill('skill') })).valid).toBe(false);
  });

  it('requires unique non-empty skill names and does not modify input arrays', () => {
    const skills = [' read ', 'write'];
    const input = packageValue({ skills });
    const result = validateAgentPreset(input);
    expect(result.valid).toBe(true);
    expect(result.preset.profile.skills).toEqual(['read', 'write']);
    expect(skills).toEqual([' read ', 'write']);
    expect(validateAgentPreset(packageValue({ skills: ['same', ' same '] })).valid).toBe(false);
    expect(validateAgentPreset(packageValue({ skills: [''] })).valid).toBe(false);
  });

  it('does not invoke skill array accessors or caller-provided iteration methods', () => {
    let invoked = false;
    const getterSkills = ['read'];
    Object.defineProperty(getterSkills, '0', { enumerable: true, get() { invoked = true; return 'read'; } });
    expect(validateAgentPreset(packageValue({ skills: getterSkills })).valid).toBe(false);
    const customSkills = ['read'];
    customSkills[Symbol.iterator] = () => { invoked = true; throw Error('Must not iterate untrusted arrays'); };
    customSkills.map = () => { invoked = true; throw Error('Must not invoke caller methods'); };
    expect(validateAgentPreset(packageValue({ skills: customSkills })).valid).toBe(false);
    expect(agentPresetFromProfile(packageValue().profile, getterSkills).valid).toBe(false);
    expect(invoked).toBe(false);
  });

  it('exports only explicitly selected profile fields and external skill names', () => {
    const profile = {
      id: 'local-agent-id', name: 'Portable', description: 'Description',
      instructions: 'Instructions', deliverables: 'Deliverables', skills: ['local-skill-id'],
      projectName: 'Private project', session: { id: 'session-id' }, credential: 'secret',
      archiveGrants: ['grant-id'], cardIds: ['card-id'], model: 'private-model', toolPermissions: ['write'],
    };
    const result = agentPresetFromProfile(profile, ['public-review-skill']);
    expect(result).toEqual({ valid: true, preset: {
      schemaVersion: 1, type: 'agent-preset', profile: {
        name: 'Portable', description: 'Description', instructions: 'Instructions',
        deliverables: 'Deliverables', skills: ['public-review-skill'],
      },
    } });
    expect(parseAgentPresetPackage(JSON.stringify(result.preset))).toEqual(result);
    expect(JSON.stringify(result)).not.toMatch(/local-agent-id|local-skill-id|session-id|secret|grant-id|card-id|private-model/);
  });

  it('parses JSON only and enforces the UTF-8 byte limit', () => {
    const validText = JSON.stringify(packageValue());
    expect(parseAgentPresetPackage(validText).valid).toBe(true);
    expect(parseAgentPresetPackage(`${' '.repeat(65537)}${validText}`).valid).toBe(false);
    expect(parseAgentPresetPackage({}).valid).toBe(false);
  });
});
