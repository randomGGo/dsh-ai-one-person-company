export function runtimeCheckpointForRequest(checkpoint, execution) {
  if (!execution?.sessionId || !execution.requestId) return null;
  return checkpoint?.runtimeSessions?.find(item => item.sessionId === execution.sessionId && item.requestId === execution.requestId) ?? null;
}
