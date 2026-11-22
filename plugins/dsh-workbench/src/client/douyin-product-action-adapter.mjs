export function createDouyinProductActionAdapter(productAction) {
  return {
    getDouyinObservationState: (cardId) => cardId === undefined ? productAction('getDouyinObservationState') : productAction('getDouyinObservationState', cardId),
    listDouyinObservationSnapshots: (accountIdentity) => accountIdentity === undefined ? productAction('listDouyinObservationSnapshots') : productAction('listDouyinObservationSnapshots', accountIdentity),
    listDouyinObservationDrafts: (accountIdentity) => accountIdentity === undefined ? productAction('listDouyinObservationDrafts') : productAction('listDouyinObservationDrafts', accountIdentity),
    listDouyinTrialRecords: (accountIdentity) => accountIdentity === undefined ? productAction('listDouyinTrialRecords') : productAction('listDouyinTrialRecords', accountIdentity),
    getDouyinHandoffEvidence: (handoffId) => productAction('getDouyinHandoffEvidence', handoffId),
    openDouyinLogin: (cardId) => cardId === undefined ? productAction('openDouyinLogin') : productAction('openDouyinLogin', cardId),
    probeDouyinAccount: (input) => productAction('probeDouyinAccount', input),
    bindDouyinAccount: (input) => productAction('bindDouyinAccount', input),
    clearDouyinAccountBinding: (input) => productAction('clearDouyinAccountBinding', input),
    enableDouyinTracking: (input) => productAction('enableDouyinTracking', input),
    disableDouyinTracking: (accountIdentity) => productAction('disableDouyinTracking', accountIdentity),
    setDouyinSelectedWork: (input) => productAction('setDouyinSelectedWork', input),
    syncDouyinObservation: (accountIdentity) => productAction('syncDouyinObservation', accountIdentity),
    syncDouyinObservationIfDue: (accountIdentity) => productAction('syncDouyinObservationIfDue', accountIdentity),
    importDouyinObservation: (input) => productAction('importDouyinObservation', input),
    createDouyinVideoHandoffDraft: (input) => productAction('createDouyinVideoHandoffDraft', input),
    createDouyinVideoTrialRecord: (input) => productAction('createDouyinVideoTrialRecord', input),
    updateDouyinVideoHandoffDraft: (input) => productAction('updateDouyinVideoHandoffDraft', input),
    createDouyinDraftHandoff: (input) => productAction('createDouyinDraftHandoff', input),
  };
}
