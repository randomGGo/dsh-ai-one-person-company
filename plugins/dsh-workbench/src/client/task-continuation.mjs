export function buildTaskContinuationEvidence(review) {
  return Object.fromEntries(['bindingVersion','parkVersion','terminalSeq','terminalReason','terminalTurn','snapshotCursor',
    'sourceEvidenceDigest','originalTurnDigest','checkpointVersion','packetVersion','summaryDigest','controlledWait','controlledWaitReceipt']
    .map((key) => [key, review[key]]));
}

export function updateHandoffNativeTextAuthorization(workspace, handoffId, authorization) {
  return { ...workspace, nativeTextAuthorizations: (workspace.nativeTextAuthorizations ?? [])
    .filter((item) => item.handoffId !== handoffId).concat(authorization ? [authorization] : []) };
}
