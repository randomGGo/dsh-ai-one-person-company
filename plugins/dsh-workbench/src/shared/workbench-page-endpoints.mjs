export function workbenchPageEndpoint(method) {
  if (method === 'getUpdateState' || method === 'getReleasePackageEvidence') return method;
  // Keep older Clients from sending their original operation to a new Host (and vice versa).
  return 'page' + method[0].toUpperCase() + method.slice(1);
}
