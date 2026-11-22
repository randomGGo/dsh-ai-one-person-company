export const WORKBENCH_SESSION_TOOL_DENIAL = 'workbench-session-tool-execution-disabled';

export function createWorkbenchSessionToolGuard(store, isClosing = () => false, allowTrustedInternal = () => false,
  isAdditionalManagedAgent = () => false, allowAdditionalTool = () => false, allowNativeFileTool = () => false) {
  return (exec) => {
    const sessionId = exec?.agent?.session?.id;
    if (typeof sessionId !== 'string' || !sessionId) return undefined;
    if (isClosing()) return WORKBENCH_SESSION_TOOL_DENIAL;
    try {
      if (isAdditionalManagedAgent(exec.agent, sessionId) === true) {
        return allowAdditionalTool(exec) === true ? undefined : WORKBENCH_SESSION_TOOL_DENIAL;
      }
      if (!store.isWorkbenchSession(sessionId)) return undefined;
      return allowTrustedInternal(exec) === true || allowNativeFileTool(exec) === true
        ? undefined : WORKBENCH_SESSION_TOOL_DENIAL;
    } catch {
      return WORKBENCH_SESSION_TOOL_DENIAL;
    }
  };
}

export function installOptionalWorkbenchSessionToolGate(ctx, store, { allowTrustedInternal = () => false,
  isAdditionalManagedAgent = () => false, allowAdditionalTool = () => false,
  allowNativeFileTool = () => false, preExecuteNativeFileTool = async () => null, postExecuteNativeFileTool } = {}) {
  let closing = false;
  let installed = false;
  const fiber = ctx.inject(['tools'], (toolCtx) => {
    let active = true;
    const isClosing = () => closing || !active;
    const unregister = toolCtx.tools.guard(createWorkbenchSessionToolGuard(store, isClosing, allowTrustedInternal,
      isAdditionalManagedAgent, allowAdditionalTool, allowNativeFileTool));
    const unregisterPreExecute = toolCtx.on('tools/pre-execute', async (exec, next) => {
      const sessionId = exec?.agent?.session?.id;
      if (typeof sessionId !== 'string' || !sessionId) return await next();
      let workbenchSession;
      try { workbenchSession = store.isWorkbenchSession(sessionId); }
      catch { return { kind: 'deny', reason: WORKBENCH_SESSION_TOOL_DENIAL }; }
      if (!workbenchSession) return await next();
      const decision = await next();
      if (!active || closing) return { kind: 'deny', reason: WORKBENCH_SESSION_TOOL_DENIAL };
      if (decision?.kind === 'deny' || decision?.kind === 'cancel') return decision;
      try {
        if (allowTrustedInternal(exec) === true || isAdditionalManagedAgent(exec.agent, sessionId) === true) return decision;
        const result = await preExecuteNativeFileTool(exec);
        if (!active || closing) return { kind: 'deny', reason: WORKBENCH_SESSION_TOOL_DENIAL };
        return result ?? decision;
      } catch {
        return { kind: 'deny', reason: WORKBENCH_SESSION_TOOL_DENIAL };
      }
    });
    const unregisterPostExecute = postExecuteNativeFileTool && toolCtx.on('tools/post-execute', async (exec, _result, next) => {
      let decision;
      try { decision = await next(); }
      catch (error) {
        const blocked = await postExecuteNativeFileTool(exec, isClosing);
        if (blocked) return blocked;
        throw error;
      }
      return await postExecuteNativeFileTool(exec, isClosing) ?? decision;
    });
    installed = true;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      active = false;
      installed = false;
      unregisterPostExecute?.();
      unregisterPreExecute?.();
      unregister();
    };
  });

  return {
    isReady() { return installed && !closing; },
    async dispose() {
      if (closing) return;
      closing = true;
      await fiber.dispose();
    },
  };
}
