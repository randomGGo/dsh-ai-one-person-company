export const EXECUTION_PERMISSION_TOOLS = ['browser', 'terminal', 'project_files', 'public_network', 'other'];
export const EXECUTION_PERMISSION_SIDE_EFFECTS = ['read_only', 'write_project_files', 'contact_external_service', 'publish_or_send', 'purchase_or_payment'];

export function isUnstartedHandoffExecution(handoff) {
  const execution = handoff?.execution ?? {};
  return ['pending', 'queued', 'queued_paused'].includes(execution.status) && !execution.sessionId && !execution.requestId;
}

function textList(value, field, maxItems, maxLength, validate, requireUnpadded = false) {
  if (!Array.isArray(value) || value.length > maxItems) throw new Error(`invalid-${field}`);
  const result = value.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > maxLength || (requireUnpadded && item !== item.trim()) || !validate(item.trim())) throw new Error(`invalid-${field}`);
    return item.trim();
  });
  if (new Set(result.map((item) => item.toLowerCase())).size !== result.length) throw new Error(`duplicate-${field}`);
  return result;
}

function validDirectory(value) {
  if (!/^[\p{L}\p{N}._ -]+(?:\/[\p{L}\p{N}._ -]+)*$/u.test(value)) return false;
  return value.split('/').every((part) => part !== '.' && part !== '..' && part === part.trim() && !part.endsWith('.'));
}

function validDomain(value) {
  const domain = value.toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(domain)) return false;
  const localSuffixes = ['localhost', 'local', 'internal', 'lan', 'home', 'home.arpa', 'test', 'invalid', 'example'];
  return !localSuffixes.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`));
}

function terminalCommandList(value) {
  if (!Array.isArray(value) || value.length > 12 || Reflect.ownKeys(value).length !== value.length + 1) throw new Error('invalid-execution-permission-terminal-commands');
  const commands = [];
  let totalLength = 0;
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid-execution-permission-terminal-commands');
    const argv = descriptor.value;
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 32 || Reflect.ownKeys(argv).length !== argv.length + 1) throw new Error('invalid-execution-permission-terminal-commands');
    const args = [];
    for (let j = 0; j < argv.length; j++) {
      const argDescriptor = Object.getOwnPropertyDescriptor(argv, String(j));
      if (!argDescriptor || !Object.hasOwn(argDescriptor, 'value')) throw new Error('invalid-execution-permission-terminal-commands');
      const arg = argDescriptor.value;
      if (typeof arg !== 'string' || arg.length > 1024 || /[\u0000-\u001f\u007f-\u009f]/u.test(arg)
        || (j === 0 && (!arg.length || !arg.trim()))) throw new Error('invalid-execution-permission-terminal-commands');
      totalLength += arg.length;
      if (totalLength > 8192) throw new Error('invalid-execution-permission-terminal-commands');
      args.push(arg);
    }
    commands.push(args);
  }
  if (new Set(commands.map((argv) => JSON.stringify(argv))).size !== commands.length) throw new Error('duplicate-execution-permission-terminal-command');
  return commands;
}

export function executionPermissionScopeSignature(scope) {
  const value = { tools: scope.tools, directories: scope.directories, domains: scope.domains, sideEffects: scope.sideEffects };
  if (scope.terminalCommands?.length) value.terminalCommands = scope.terminalCommands;
  return JSON.stringify(value);
}
export function prepareExecutionPermissionScope(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Reflect.ownKeys(input).some((key) => typeof key !== 'string' || !['handoffId', 'tools', 'directories', 'domains', 'sideEffects', 'terminalCommands'].includes(key))) {
    throw new Error('invalid-execution-permission-input');
  }
  const handoffId = typeof input.handoffId === 'string' && input.handoffId.length <= 80 && input.handoffId.trim().length <= 80
    ? input.handoffId.trim() : '';
  if (!handoffId) throw new Error('invalid-execution-permission-handoff');
  const tools = textList(input.tools, 'execution-permission-tools', 8, 40, (value) => EXECUTION_PERMISSION_TOOLS.includes(value)).sort();
  const directories = textList(input.directories, 'execution-permission-directories', 12, 180, validDirectory, true).sort();
  const domains = textList(input.domains, 'execution-permission-domains', 12, 253, validDomain).map((value) => value.toLowerCase()).sort();
  const sideEffects = textList(input.sideEffects, 'execution-permission-side-effects', 8, 40, (value) => EXECUTION_PERMISSION_SIDE_EFFECTS.includes(value)).sort();
  const terminalCommands = input.terminalCommands === undefined ? [] : terminalCommandList(input.terminalCommands);
  if (!tools.length || !sideEffects.length || !(directories.length || domains.length)) throw new Error('execution-permission-scope-required');
  if (sideEffects.includes('read_only') && sideEffects.length > 1) throw new Error('execution-permission-read-only-exclusive');
  if (tools.includes('terminal') && !directories.length) throw new Error('execution-permission-terminal-directory-required');
  if (tools.includes('terminal') && !terminalCommands.length) throw new Error('execution-permission-terminal-commands-required');
  if (!tools.includes('terminal') && terminalCommands.length) throw new Error('execution-permission-terminal-command-requires-terminal');
  if (tools.includes('project_files') && !directories.length) throw new Error('execution-permission-project-files-directory-required');
  if ((tools.includes('browser') || tools.includes('public_network')) && !domains.length) throw new Error('execution-permission-network-domain-required');
  if (sideEffects.includes('write_project_files') && (!(tools.includes('project_files') || tools.includes('terminal')) || !directories.length)) {
    throw new Error('execution-permission-write-scope-required');
  }
  if (sideEffects.some((effect) => ['contact_external_service', 'publish_or_send', 'purchase_or_payment'].includes(effect))
    && (!(tools.includes('browser') || tools.includes('public_network')) || !domains.length)) {
    throw new Error('execution-permission-external-scope-required');
  }
  return { handoffId, tools, directories, domains, sideEffects, terminalCommands };
}
