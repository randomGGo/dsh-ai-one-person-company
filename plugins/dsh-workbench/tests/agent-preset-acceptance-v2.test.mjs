import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILTIN_AGENT_PRESETS } from '../src/shared/agent-preset-catalog.mjs';
import { parseAgentPresetPackage, validateAgentPreset } from '../src/shared/agent-preset.mjs';

for (const { key, preset } of BUILTIN_AGENT_PRESETS) {
  test(`v2 accepts built-in ${key} with no skills`, () => {
    const result = parseAgentPresetPackage(JSON.stringify(preset));
    assert.equal(result.valid, true);
    assert.deepEqual(result.preset.profile.skills, []);
  });

  test(`v2 accepts built-in ${key} with an example skill`, () => {
    const input = structuredClone(preset);
    input.profile.skills = [' Example Skill '];
    const result = parseAgentPresetPackage(JSON.stringify(input));
    assert.equal(result.valid, true);
    assert.deepEqual(result.preset.profile.skills, ['Example Skill']);
  });
}

function configured(skills) {
  return {
    schemaVersion: 1,
    type: 'agent-preset',
    profile: { name: 'Example', description: '', instructions: '', deliverables: '', skills },
  };
}

test('configured names are trimmed and preserved in a new array', () => {
  const value = configured([' Skill A ', 'Skill B']);
  const result = validateAgentPreset(value);
  assert.equal(result.valid, true);
  assert.deepEqual(result.preset.profile.skills, ['Skill A', 'Skill B']);
  assert.deepEqual(value.profile.skills, [' Skill A ', 'Skill B']);
  assert.notEqual(result.preset.profile.skills, value.profile.skills);
});

for (const [label, skills] of [
  ['empty string', ['']], ['whitespace only', ['   ']],
  ['number', [42]], ['null', [null]], ['object', [{}]], ['non-array', 'Skill A'],
  ['duplicate after trimming', ['Skill A', ' Skill A ']],
]) {
  test(`v2 rejects ${label}`, () => {
    for (const result of [validateAgentPreset(configured(skills)), parseAgentPresetPackage(JSON.stringify(configured(skills)))]) {
      assert.equal(result.valid, false);
      assert.ok(result.errors.length > 0);
      assert.equal(Object.hasOwn(result, 'preset'), false);
    }
  });
}

for (const [label, value] of [
  ['root', { ...configured([]), unexpected: true }],
  ['profile', { ...configured([]), profile: { ...configured([]).profile, unexpected: true } }],
]) {
  test(`v2 rejects unknown ${label} fields from ordinary JSON input`, () => {
    const result = parseAgentPresetPackage(JSON.stringify(value));
    assert.equal(result.valid, false);
    assert.ok(result.errors.length > 0);
    assert.equal(Object.hasOwn(result, 'preset'), false);
  });
}
