import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ArchiveMaintenancePanel } from '../src/client/ArchiveMaintenancePanel.jsx';
import { ArchiveRoutinePolicyPanel, issueRoutinePolicy, listRoutinePolicyMetadata, policyStatus, revokeRoutinePolicy,
  routinePolicyRevokeInput, routineProofFromOwnerView, shouldShowArchiveMaintenancePanel } from '../src/client/ArchiveRoutinePolicyPanel.jsx';

const ownerView = (overrides = {}) => ({ id: 'written-proof-1', proposalDigest: 'a'.repeat(64), status: 'written',
  archiveBindingId: 'synthetic-binding', relativePath: '02-项目档案/项目甲/说明.md', currentMatchesProposal: true,
  proposalText: '# 合成档案\n<!-- archive-routine:status:begin -->\n已核准\n<!-- archive-routine:status:end -->\n', ...overrides });
const adapter = () => ({
  listArchiveRoutineWriterPolicies: vi.fn(async () => []),
  issueArchiveRoutineWriterPolicy: vi.fn(async () => ({ policyId: 'policy-1' })),
  revokeArchiveRoutineWriterPolicy: vi.fn(async () => ({ revokedAt: new Date().toISOString() })),
});

describe('ArchiveRoutinePolicyPanel', () => {
  it('does not show the maintenance or routine UI without an accepted source or saved proposal', () => {
    const html = renderToStaticMarkup(React.createElement(ArchiveMaintenancePanel, {
      adapter: {}, sourceHandoff: { id: 'source', agentId: 'owner', snapshot: { card: { projectName: '项目甲' } } },
      handoffs: [], agents: [], reviewRequests: [],
    }));
    expect(html).toBe('');
  });

  it('does not render when the routine Owner adapter is not connected', () => {
    const html = renderToStaticMarkup(React.createElement(ArchiveRoutinePolicyPanel, {
      projectName: '项目甲', ownerView: ownerView(), adapter: {},
    }));
    expect(html).toBe('');
  });

  it('uses only the selected written Owner view and renders its real scope', () => {
    const current = ownerView();
    const proof = routineProofFromOwnerView(current, '项目甲');
    const html = renderToStaticMarkup(React.createElement(ArchiveRoutinePolicyPanel, {
      projectName: '项目甲', ownerView: current, adapter: adapter(),
    }));
    expect(proof).toMatchObject({ proposalId: current.id, proposalDigest: current.proposalDigest,
      projectName: '项目甲', bindingId: current.archiveBindingId, relativePath: current.relativePath,
      sections: [{ sectionId: 'status' }] });
    expect(html).toContain('项目甲');
    expect(html).toContain(current.relativePath);
    expect(html).not.toContain('此项目和档案绑定下尚无授权');
    expect(html).toContain('失败或结果未知也可能占用尝试次数');
    expect(html).toContain('<details><summary>查看绑定与摘要</summary>');
    expect(html).not.toContain('选择已核验提案');
    expect(routineProofFromOwnerView(ownerView({ status: 'proposed' }), '项目甲')).toBeNull();
    expect(routineProofFromOwnerView(ownerView({ currentMatchesProposal: false }), '项目甲')).toBeNull();
  });

  it('requests policy metadata for the project without loading proposal bodies', async () => {
    const client = adapter();
    client.getArchiveMaintenanceOwnerView = vi.fn(() => { throw new Error('proposal body read forbidden'); });
    client.listArchiveMaintenanceProposals = vi.fn(() => { throw new Error('proposal scan forbidden'); });
    const result = await listRoutinePolicyMetadata(client, '项目甲');
    expect(result).toEqual([]);
    expect(client.listArchiveRoutineWriterPolicies).toHaveBeenCalledExactlyOnceWith({ projectName: '项目甲' });
    expect(client.getArchiveMaintenanceOwnerView).not.toHaveBeenCalled();
    expect(client.listArchiveMaintenanceProposals).not.toHaveBeenCalled();
  });

  it('sends the selected proof and exact section on issue, and only the policy id on revoke', async () => {
    const client = adapter();
    const proof = routineProofFromOwnerView(ownerView(), '项目甲');
    const expiresAt = '2026-11-13T00:00:00.000Z';
    await issueRoutinePolicy(client, proof, 'status', expiresAt, 2);
    expect(client.issueArchiveRoutineWriterPolicy).toHaveBeenCalledExactlyOnceWith({
      proposalId: 'written-proof-1', sectionId: 'status', expiresAt, maxAttempts: 2,
      assurance: 'strong',
    });
    expect(proof).toMatchObject({ projectName: '项目甲', bindingId: 'synthetic-binding',
      relativePath: '02-项目档案/项目甲/说明.md', proposalDigest: 'a'.repeat(64) });
    const policy = { policyId: 'policy-1', projectName: '项目甲', bindingId: 'synthetic-binding',
      relativePath: '02-项目档案/项目甲/说明.md', sectionId: 'status', proofProposalId: proof.proposalId,
      proofProposalDigest: proof.proposalDigest };
    await revokeRoutinePolicy(client, policy);
    expect(client.revokeArchiveRoutineWriterPolicy).toHaveBeenCalledExactlyOnceWith({ policyId: 'policy-1' });
    expect(routinePolicyRevokeInput(policy)).toEqual({ policyId: 'policy-1' });
    expect(policyStatus({ revokedAt: null, expiresAt: '2020-01-01T00:00:00.000Z', attempts: 0, maxAttempts: 1 })).toBe('已过期');
  });

  it('shows existing proposals even before a workflow is marked accepted, but not an empty source', () => {
    expect(shouldShowArchiveMaintenancePanel(false, [{ id: 'proposal' }])).toBe(true);
    expect(shouldShowArchiveMaintenancePanel(false, [])).toBe(false);
    expect(shouldShowArchiveMaintenancePanel(true, [])).toBe(true);
  });
});
