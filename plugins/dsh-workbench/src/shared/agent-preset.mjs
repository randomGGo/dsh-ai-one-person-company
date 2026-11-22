const MAX_PACKAGE_BYTES = 64 * 1024;
const PROFILE_FIELDS = ['name', 'description', 'instructions', 'deliverables', 'skills'];
const ROOT_FIELDS = ['schemaVersion', 'type', 'profile'];

function invalid(...errors) {
  return { valid: false, errors: [...new Set(errors.filter(Boolean))] };
}

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readRecord(value, allowed) {
  if (!isRecord(value)) return null;
  const fields = Object.create(null);
  let unsupported = false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      unsupported = true;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
    fields[key] = descriptor.value;
  }
  return { fields, unsupported };
}

export function validateAgentPreset(value) {
  try {
    const root = readRecord(value, ROOT_FIELDS);
    if (!root) return invalid('Package must be a plain data object.');
    const errors = [];
    if (root.unsupported) errors.push('Package contains unsupported fields.');
    if (root.fields.schemaVersion !== 1) errors.push('Unsupported schema version.');
    if (root.fields.type !== 'agent-preset') errors.push('Package type must be agent-preset.');
    const profile = readRecord(root.fields.profile, PROFILE_FIELDS);
    if (!profile) return invalid(...errors, 'Profile must be a plain data object.');
    if (profile.unsupported) errors.push('Profile contains unsupported fields.');

    const { name, description, instructions, deliverables, skills } = profile.fields;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) errors.push('Name must be 1 to 80 characters.');
    if (typeof description !== 'string' || description.length > 600) errors.push('Description must be at most 600 characters.');
    if (typeof instructions !== 'string' || instructions.length > 20000) errors.push('Instructions must be at most 20000 characters.');
    if (typeof deliverables !== 'string' || deliverables.length > 2000) errors.push('Deliverables must be at most 2000 characters.');
    const skillNames = [];
    if (!Array.isArray(skills) || Object.getPrototypeOf(skills) !== Array.prototype || skills.length > 50) errors.push('Skills must be an array of at most 50 names.');
    else {
      const seen = new Set();
      const keys = Reflect.ownKeys(skills);
      if (keys.length !== skills.length + 1 || keys.some((key) => key !== 'length'
        && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= skills.length))) {
        errors.push('Skills must contain only ordinary name entries.');
      }
      for (let index = 0; index < skills.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(skills, String(index));
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
          errors.push('Skills must contain only ordinary name entries.');
          break;
        }
        const skill = descriptor.value;
        if (typeof skill !== 'string' || !skill.trim() || skill.trim().length > 120) {
          errors.push('Each skill must be a non-empty name of at most 120 characters.');
          break;
        }
        const key = skill.trim();
        if (seen.has(key)) {
          errors.push('Skill names must be unique.');
          break;
        }
        seen.add(key);
        skillNames.push(key);
      }
    }
    if (errors.length) return invalid(...errors);
    const preset = {
      schemaVersion: 1,
      type: 'agent-preset',
      profile: {
        name: name.trim(), description, instructions, deliverables,
        skills: skillNames,
      },
    };
    if (new TextEncoder().encode(JSON.stringify(preset)).byteLength > MAX_PACKAGE_BYTES) {
      return invalid('Package must be no larger than 64 KiB when serialized.');
    }
    return { valid: true, preset };
  } catch {
    return invalid('Package is invalid.');
  }
}

export function parseAgentPresetPackage(text) {
  if (typeof text !== 'string' || text.length > MAX_PACKAGE_BYTES
    || new TextEncoder().encode(text).byteLength > MAX_PACKAGE_BYTES) {
    return invalid('Package must be valid JSON no larger than 64 KiB.');
  }
  try { return validateAgentPreset(JSON.parse(text)); }
  catch { return invalid('Package must contain valid JSON.'); }
}

export function agentPresetFromProfile(profile, skillNames) {
  return validateAgentPreset({
    schemaVersion: 1,
    type: 'agent-preset',
    profile: {
      name: profile?.name,
      description: profile?.description,
      instructions: profile?.instructions,
      deliverables: profile?.deliverables,
      skills: skillNames,
    },
  });
}
