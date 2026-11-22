export function isNativeToolScope(agent, NativeToolExecutor = null) {
  const tools = agent?.ctx?.tools;
  if (typeof tools?.register !== 'function' || typeof tools.get !== 'function') return false;
  try {
    if (typeof tools.selectExecutor === 'function') {
      if (typeof NativeToolExecutor !== 'function') return false;
      const selected = tools.selectExecutor(agent);
      return Object.getPrototypeOf(selected) === NativeToolExecutor.prototype;
    }
    return tools.modeFor?.(agent) === 'native';
  } catch {
    return false;
  }
}

export function isNativeToolInvocation(exec, NativeToolExecutor) {
  return exec?.parent === undefined && isNativeToolScope(exec?.agent, NativeToolExecutor);
}
