import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { SyntheticReadBroker, SYNTHETIC_READ_CONTENTS, SYNTHETIC_READ_CONTENT_SHA256, SYNTHETIC_READ_PROJECT, SYNTHETIC_READ_RESOURCES, SYNTHETIC_READ_TTL_MS } from '../src/shared/synthetic-read-grant.mjs';
import { syntheticReadGrantIssueInput, syntheticReadInput, syntheticReadRevokeInput } from '../src/client/schemas.mjs';
import { SyntheticReadGrantPanel } from '../src/preview/DevelopmentAcceptancePage.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';

const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function ownerService(store, kind = 'owner') {
  class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
  const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
  return new Service({ invocation: { peer: { principal: { kind } } } }, store, {});
}

function remoteStore(broker) {
  return {
    db: { prepare: () => ({ all: () => [], get: () => ({ changes: 0, data_version: 1 }) }) },
    getWorkspaceOrganization: () => ({ agents: [], teamProposalAgents: [] }),
    getExecutionSettings: () => ({ maxConcurrent: 1 }), listAgentSessionUsages: () => [],
    listCards: () => [], listHandoffs: () => [], listUnassignedTargets: () => [], listProjectProgress: () => [],
    listReviewRequests: () => [], listExecutionPermissionRequests: () => [], listTopicCandidates: () => [], listOsActionProposals: () => [],
    listNativeTextAuthorizations: () => [],
    listModelTrialPreparations: () => [], getSyntheticArchiveDrill: () => null, getSyntheticOfflineTrial: () => null,
    getSyntheticReadMetadata: () => broker.getMetadata(),
    issueSyntheticReadGrant: (input) => { broker.issue(input); return broker.getMetadata(); },
    readSyntheticResource: (input) => broker.read(input),
    revokeSyntheticReadGrant: (input) => { broker.revoke(input); return broker.getMetadata(); },
  };
}

describe('synthetic single-project read grant', () => {
  it('returns only directory metadata until an explicitly authorized file is read, and preserves its fixed digest', async () => {
    const digestsBefore = Object.fromEntries(SYNTHETIC_READ_RESOURCES.map(({ id }) => [id, digest(SYNTHETIC_READ_CONTENTS[id])]));
    const broker = new SyntheticReadBroker();
    const store = remoteStore(broker);
    const owner = ownerService(store);
    const workspace = await owner.getWorkspace();
    expect(workspace.syntheticRead).toMatchObject({ project: SYNTHETIC_READ_PROJECT, grant: null });
    expect(JSON.stringify(workspace.syntheticRead)).not.toContain('这是程序内置');
    expect(workspace.syntheticRead.resources.map(({ id }) => id)).toEqual(SYNTHETIC_READ_RESOURCES.map(({ id }) => id));

    const resource = SYNTHETIC_READ_RESOURCES[0];
    const grant = await owner.issueSyntheticReadGrant({ resourceIds: [resource.id] });
    expect(grant.grant).toMatchObject({ status: 'active', projectId: SYNTHETIC_READ_PROJECT.id, resourceIds: [resource.id], actions: ['read'] });
    expect(grant.grant.remainingMs).toBeGreaterThan(0);
    await expect(owner.readSyntheticResource({ grantId: grant.grant.grantId, projectId: SYNTHETIC_READ_PROJECT.id, resourceId: SYNTHETIC_READ_RESOURCES[1].id, action: 'read' })).rejects.toThrow('synthetic-read-scope-denied');
    const read = await owner.readSyntheticResource({ grantId: grant.grant.grantId, projectId: SYNTHETIC_READ_PROJECT.id, resourceId: resource.id, action: 'read' });
    expect(read.content).toBe(SYNTHETIC_READ_CONTENTS[resource.id]);
    expect(read.contentSha256).toBe(SYNTHETIC_READ_CONTENT_SHA256[resource.id]);
    expect(digest(read.content)).toBe(read.contentSha256);
    for (const item of SYNTHETIC_READ_RESOURCES) {
      expect(digest(SYNTHETIC_READ_CONTENTS[item.id])).toBe(digestsBefore[item.id]);
      expect(digestsBefore[item.id]).toBe(SYNTHETIC_READ_CONTENT_SHA256[item.id]);
    }

    const markup = renderToStaticMarkup(React.createElement(SyntheticReadGrantPanel, { metadata: grant, preview: false, busy: false }));
    expect(markup).toContain('单项目短期只读授权演练');
    expect(markup).toContain('阶段记录样例.md');
    expect(markup).not.toContain(SYNTHETIC_READ_CONTENTS[resource.id]);
  });

  it('rejects other-project, unselected, non-whitelisted, and injected input; only owner can use Host endpoints', async () => {
    const broker = new SyntheticReadBroker();
    const owner = ownerService(remoteStore(broker));
    const guest = ownerService(remoteStore(broker), 'agent');
    const resource = SYNTHETIC_READ_RESOURCES[0];
    const unselected = SYNTHETIC_READ_RESOURCES[1];
    const grant = await owner.issueSyntheticReadGrant({ resourceIds: [resource.id] });
    const input = { grantId: grant.grant.grantId, projectId: SYNTHETIC_READ_PROJECT.id, resourceId: resource.id, action: 'read' };
    await expect(guest.readSyntheticResource(input)).rejects.toThrow('owner-required');
    await expect(guest.issueSyntheticReadGrant({ resourceIds: [resource.id] })).rejects.toThrow('owner-required');
    await expect(owner.readSyntheticResource({ ...input, projectId: 'real-project-99' })).rejects.toThrow('synthetic-read-scope-denied');
    await expect(owner.readSyntheticResource({ ...input, resourceId: unselected.id })).rejects.toThrow('synthetic-read-scope-denied');
    await expect(owner.readSyntheticResource({ ...input, action: 'write' })).rejects.toThrow('synthetic-read-scope-denied');
    await expect(owner.readSyntheticResource({ ...input, path: 'C:\\private\\archive.md', content: 'attempted injection' })).rejects.toThrow('invalid-synthetic-read-input');
    await expect(owner.issueSyntheticReadGrant({ resourceIds: ['real-file'] })).rejects.toThrow('synthetic-read-resource-not-whitelisted');
    await expect(owner.issueSyntheticReadGrant({ resourceIds: [resource.id], projectId: 'real-project-99' })).rejects.toThrow('invalid-synthetic-read-input');
    await expect(owner.issueSyntheticReadGrant({ resourceIds: Array(1) })).rejects.toThrow('synthetic-read-resource-not-whitelisted');

    expect(syntheticReadGrantIssueInput().safeParse({ resourceIds: [resource.id] }).success).toBe(true);
    expect(syntheticReadGrantIssueInput().safeParse({ resourceIds: [resource.id], projectId: 'real-project-99' }).success).toBe(false);
    expect(syntheticReadInput().safeParse({ ...input, path: 'archive.md' }).success).toBe(false);
    expect(syntheticReadRevokeInput().safeParse({ grantId: grant.grant.grantId, resourceId: resource.id }).success).toBe(false);
  });

  it('expires irreversibly on the monotonic clock, supports revocation, and invalidates replaced or restarted sessions', async () => {
    let wallNow = Date.UTC(2026, 10, 6, 3);
    let monotonicNow = 100;
    let id = 0;
    const broker = new SyntheticReadBroker({ now: () => wallNow, monotonicNow: () => monotonicNow, createId: () => `grant-${++id}` });
    const firstResource = SYNTHETIC_READ_RESOURCES[0];
    const secondResource = SYNTHETIC_READ_RESOURCES[1];
    const first = broker.issue({ resourceIds: [firstResource.id] });
    expect(first.remainingMs).toBe(SYNTHETIC_READ_TTL_MS);
    const oldInput = { grantId: first.grantId, projectId: SYNTHETIC_READ_PROJECT.id, resourceId: firstResource.id, action: 'read' };
    expect(broker.read(oldInput).contentSha256).toBe(SYNTHETIC_READ_CONTENT_SHA256[firstResource.id]);
    monotonicNow += SYNTHETIC_READ_TTL_MS + 1;
    wallNow -= 60 * 60 * 1000;
    expect(broker.getMetadata().grant.status).toBe('expired');
    monotonicNow -= SYNTHETIC_READ_TTL_MS + 1;
    expect(broker.getMetadata().grant.status).toBe('expired');
    expect(() => broker.read(oldInput)).toThrow('synthetic-read-grant-expired');

    const second = broker.issue({ resourceIds: [secondResource.id] });
    expect(() => broker.read(oldInput)).toThrow('synthetic-read-grant-stale');
    const secondInput = { grantId: second.grantId, projectId: SYNTHETIC_READ_PROJECT.id, resourceId: secondResource.id, action: 'read' };
    expect(broker.read(secondInput).contentSha256).toBe(SYNTHETIC_READ_CONTENT_SHA256[secondResource.id]);
    expect(broker.revoke({ grantId: second.grantId }).status).toBe('revoked');
    expect(() => broker.read(secondInput)).toThrow('synthetic-read-grant-revoked');
    const third = broker.issue({ resourceIds: [firstResource.id] });
    expect(() => broker.read(secondInput)).toThrow('synthetic-read-grant-stale');

    const restartedBroker = new SyntheticReadBroker({ now: () => wallNow, monotonicNow: () => monotonicNow, createId: () => 'new-process-grant' });
    expect(restartedBroker.getMetadata().grant).toBeNull();
    expect(() => restartedBroker.read({ ...oldInput, grantId: third.grantId })).toThrow('synthetic-read-grant-stale');
    broker.close();
    expect(() => broker.getMetadata()).toThrow('synthetic-read-session-expired');

    const fixture = createFixtureAdapter();
    const previewMetadata = (await fixture.getWorkspace()).syntheticRead;
    expect(previewMetadata.grant).toBeNull();
    const previewGrant = await fixture.issueSyntheticReadGrant({ resourceIds: [firstResource.id] });
    expect((await fixture.getWorkspace()).syntheticRead.grant.grantId).toBe(previewGrant.grant.grantId);
  });
});
