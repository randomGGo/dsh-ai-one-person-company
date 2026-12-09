import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createWorkbenchRemoteService } from '../src/host/remote-service.mjs';
import { SyntheticOfflineTrialService } from '../src/host/synthetic-offline-trial.mjs';
import { longTermModelContractDraftInput, syntheticOfflineTrialInput } from '../src/client/schemas.mjs';
import { LongTermServiceContractPanel } from '../src/client/WorkspacePages.jsx';
import { SyntheticOfflineTransportPanel } from '../src/preview/DevelopmentAcceptancePage.jsx';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { MODEL_TRIAL_PROMPT, MODEL_TRIAL_PROMPT_ID } from '../src/shared/model-trial.mjs';
import { longTermModelContractContentDigest } from '../src/shared/long-term-model-contract.mjs';
import {
  buildSyntheticOfflineInput,
  SYNTHETIC_OFFLINE_CONTRACT,
  SYNTHETIC_OFFLINE_CONTRACT_ID,
  SYNTHETIC_OFFLINE_PROVIDER_ID,
  SYNTHETIC_OFFLINE_REPLY,
} from '../src/shared/synthetic-offline-trial.mjs';

function ownerService(store, kind = 'owner') {
  class RemoteBase { constructor(ctx) { this.ctx = ctx; } }
  const Service = createWorkbenchRemoteService({ Remote: () => () => {}, TypertRemoteService: RemoteBase });
  return new Service({ invocation: { peer: { principal: { kind } } } }, store, {});
}

describe('synthetic-only offline transport', () => {
  it('passes only the fixed synthetic request to an in-process fake and returns a minimal safe receipt', async () => {
    const requests = [];
    const service = new SyntheticOfflineTrialService({
      transport: async (request) => { requests.push(structuredClone(request)); return { status: 'simulated', responseBody: 'secret-response', apiKey: 'secret-key' }; },
      now: () => new Date('2026-11-06T12:00:00.000Z'),
    });
    const receiptState = await service.run(buildSyntheticOfflineInput());
    expect(requests).toEqual([{
      providerId: SYNTHETIC_OFFLINE_PROVIDER_ID,
      contractId: SYNTHETIC_OFFLINE_CONTRACT_ID,
      promptId: MODEL_TRIAL_PROMPT_ID,
      prompt: MODEL_TRIAL_PROMPT,
      syntheticOnly: true,
      realSend: false,
      requestCount: 1,
    }]);
    expect(requests[0].prompt).toBe(MODEL_TRIAL_PROMPT);
    expect(Object.keys(receiptState.latestReceipt).sort()).toEqual([
      'actualRequestCount', 'contract', 'contractId', 'createdAt', 'id', 'mode', 'promptId', 'providerId',
      'realServiceContacted', 'simulatedRequestCount', 'status', 'summary',
    ].sort());
    expect(receiptState.latestReceipt).toMatchObject({
      mode: 'synthetic_offline', providerId: SYNTHETIC_OFFLINE_PROVIDER_ID, contractId: SYNTHETIC_OFFLINE_CONTRACT_ID,
      promptId: MODEL_TRIAL_PROMPT_ID, status: 'simulated', simulatedRequestCount: 1,
      actualRequestCount: 0, realServiceContacted: false, summary: SYNTHETIC_OFFLINE_REPLY,
    });
    expect(receiptState.contract).toEqual(SYNTHETIC_OFFLINE_CONTRACT);
    expect(JSON.stringify(receiptState)).not.toContain('secret');
    expect(JSON.stringify(receiptState)).not.toContain(MODEL_TRIAL_PROMPT);
    const nextProcess = new SyntheticOfflineTrialService();
    expect(nextProcess.getCurrent().latestReceipt).toBeNull();
    const markup = renderToStaticMarkup(React.createElement(SyntheticOfflineTransportPanel, { state: receiptState, busy: false }));
    expect(markup).toContain('模拟发送：1 次 · 实际请求：0 次');
    expect(markup).toContain('本合同适用范围仅限合成预检');
    expect(markup).not.toContain('secret-response');
    expect(markup).not.toContain('API Key</label>');

  });

  it('rejects unreviewed, real, extra-field, and injected inputs before transport; sanitizes fake failures', async () => {
    const requests = [];
    const service = new SyntheticOfflineTrialService({ transport: async (request) => { requests.push(request); return { status: 'simulated' }; } });
    const valid = buildSyntheticOfflineInput();
    const invalid = [
      [{ ...valid, contractReviewed: false }, 'synthetic-offline-contract-review-required'],
      [{ ...valid, providerId: 'provider.real.example' }, 'synthetic-offline-contract-mismatch'],
      [{ ...valid, promptId: 'user-prompt-id' }, 'synthetic-offline-contract-mismatch'],
      [{ ...valid, realSend: true }, 'synthetic-offline-real-send-forbidden'],
      [{ ...valid, endpoint: 'https://example.invalid', apiKey: 'private-secret' }, 'invalid-synthetic-offline-input'],
      [{ ...valid, userText: 'real material' }, 'invalid-synthetic-offline-input'],
    ];
    for (const [input, error] of invalid) await expect(service.run(input)).rejects.toThrow(error);
    expect(requests).toHaveLength(0);
    expect(service.getCurrent().latestReceipt).toBeNull();

    expect(syntheticOfflineTrialInput().safeParse(valid).success).toBe(true);
    for (const [input] of invalid) expect(syntheticOfflineTrialInput().safeParse(input).success).toBe(false);

    const failing = new SyntheticOfflineTrialService({ transport: async () => { throw new Error('apiKey=private-secret'); } });
    const failure = await failing.run(valid).then(() => null, (error) => error);
    expect(failure?.message).toBe('synthetic-offline-transport-failed');
    expect(failure?.cause).toBeUndefined();
    expect(JSON.stringify(failing.getCurrent())).not.toContain('private-secret');
    expect(failing.getCurrent().latestReceipt).toBeNull();
  });

  it('keeps the endpoint owner-only and leaves B04 records and task queues unchanged', async () => {
    const service = new SyntheticOfflineTrialService();
    const store = {
      runSyntheticOfflineTrial: (input) => service.run(input),
    };
    const guest = ownerService(store, 'agent');
    const owner = ownerService(store);
    await expect(guest.runSyntheticOfflineTrial(buildSyntheticOfflineInput())).rejects.toThrow('owner-required');
    const fixture = createFixtureAdapter();
    const before = await fixture.getWorkspace();
    const result = await fixture.runSyntheticOfflineTrial(buildSyntheticOfflineInput());
    const after = await fixture.getWorkspace();
    expect(result.latestReceipt).toMatchObject({ simulatedRequestCount: 1, actualRequestCount: 0, realServiceContacted: false });
    expect(after.modelTrialPreparations).toEqual(before.modelTrialPreparations);
    expect(after.handoffs).toEqual(before.handoffs);
    await expect(owner.runSyntheticOfflineTrial(buildSyntheticOfflineInput())).resolves.toMatchObject({ latestReceipt: { status: 'simulated' } });
  });

  it('stores one current, owner-only long-term service draft without touching existing trial or task data', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-long-term-contract-'));
    let store = new WorkbenchStore(stateDir);
    try {
      const preparation = store.prepareModelTrial({
        providerId: 'provider.example', modelId: 'model-v7.2', currency: 'USD',
        amountCeiling: '0.25', billingBasis: '合成测试用待核验依据',
      });
      const preparationsBefore = store.listModelTrialPreparations();
      const offlineBefore = store.getSyntheticOfflineTrial();
      const databasePath = store.databasePath;
      store.close();

      const oldDatabase = new DatabaseSync(databasePath);
      oldDatabase.exec('DROP TABLE workbench_long_term_model_contract_draft');
      oldDatabase.close();

      store = new WorkbenchStore(stateDir);
      expect(store.getLongTermModelContractDraft()).toBeNull();
      expect(store.listModelTrialPreparations()).toEqual(preparationsBefore);
      const owner = ownerService(store);
      const guest = ownerService(store, 'agent');
      await expect(guest.saveLongTermModelContractDraft({
        supplierName: '合成供应方', providerId: 'provider.example',
        chargePolicy: '合成条件', retentionPolicy: '合成保留条件',
      })).rejects.toThrow('owner-required');
      expect((await owner.getWorkspace()).longTermServiceContractDraft).toBeNull();

      const valid = {
        supplierName: '示例服务方',
        providerId: 'provider.example',
        chargePolicy: '收费单位与价格依据：测试版本，尚待核验',
        retentionPolicy: '输入与输出保留期限及删除依据：尚待核验',
      };
      expect(longTermModelContractDraftInput().parse(valid)).toEqual(valid);
      for (const invalid of [
        { ...valid, extra: 'must reject' },
        { ...valid, supplierName: ' ' },
        { ...valid, providerId: ' provider.example' },
        { ...valid, providerId: 'provider.example ' },
        { ...valid, chargePolicy: 'x'.repeat(601) },
        { ...valid, retentionPolicy: '' },
      ]) expect(longTermModelContractDraftInput().safeParse(invalid).success).toBe(false);
      await expect(owner.saveLongTermModelContractDraft({ ...valid, extra: 'must reject' })).rejects.toThrow('invalid-long-term-model-contract-draft');
      await expect(owner.saveLongTermModelContractDraft({ ...valid, providerId: ' provider.example' })).rejects.toThrow('invalid-provider-id');
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_long_term_model_contract_draft').get().count).toBe(0);

      const first = await owner.saveLongTermModelContractDraft(valid);
      expect(first).toMatchObject({
        id: 'current', ...valid,
        contentScope: 'synthetic_only',
        credentialPolicy: 'local_user_configuration',
        verificationStatus: 'pending_verification',
        approvalStatus: 'pending_approval',
      });
      expect(first.updatedAt).toEqual(expect.any(String));
      expect(first.contentDigestVersion).toBe('dsh-long-term-model-contract-v1');
      expect(store.db.prepare('PRAGMA table_info(workbench_long_term_model_contract_draft)').all().map(({ name }) => name)).not.toContain('content_digest');
      expect(first.contentDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(first.contentDigest).toBe(await longTermModelContractContentDigest(valid));
      expect((await owner.getWorkspace()).longTermServiceContractDraft.contentDigest).toBe(first.contentDigest);
      const sameContent = await owner.saveLongTermModelContractDraft({ ...valid, supplierName: ' 示例服务方 ', chargePolicy: ' 收费单位与价格依据：测试版本，尚待核验 ', retentionPolicy: ' 输入与输出保留期限及删除依据：尚待核验 ' });
      expect(sameContent.contentDigest).toBe(first.contentDigest);
      const updated = await owner.saveLongTermModelContractDraft({
        ...valid, supplierName: '另一个服务方', chargePolicy: '更新后的收费依据',
      });
      expect(updated).toMatchObject({
        id: 'current', supplierName: '另一个服务方', providerId: valid.providerId,
        chargePolicy: '更新后的收费依据', retentionPolicy: valid.retentionPolicy,
        verificationStatus: 'pending_verification', approvalStatus: 'pending_approval',
      });
      expect(updated.contentDigest).not.toBe(first.contentDigest);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_long_term_model_contract_draft').get().count).toBe(1);
      expect(store.listModelTrialPreparations()).toEqual(preparationsBefore);
      expect(store.listModelTrialPreparations().find(({ id }) => id === preparation.id)).toEqual(preparation);
      expect(store.listHandoffs()).toEqual([]);
      expect(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_execution_queue').get().count).toBe(0);
      expect(store.listModelTrialAttempts()).toEqual([]);
      expect(store.getSyntheticOfflineTrial()).toEqual(offlineBefore);

      store.close();
      store = new WorkbenchStore(stateDir);
      expect(store.getLongTermModelContractDraft()).toEqual(updated);
      expect((await ownerService(store).getWorkspace()).longTermServiceContractDraft).toEqual(updated);
    } finally {
      if (!store.closed) store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('prevents concurrent null and stale-digest saves across stores while preserving legacy and idempotent calls', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-long-term-contract-race-'));
    let firstStore = new WorkbenchStore(stateDir);
    let secondStore = new WorkbenchStore(stateDir);
    try {
      const original = { supplierName: '合成供应方甲', providerId: 'provider.race', chargePolicy: '原收费条件', retentionPolicy: '原保留条件' };
      const inserted = firstStore.saveLongTermModelContractDraft({ ...original, expectedContentDigest: null });
      expect(() => secondStore.saveLongTermModelContractDraft({ ...original, supplierName: '并发供应方乙', expectedContentDigest: null }))
        .toThrow('long-term-model-contract-version-conflict');
      expect(secondStore.getLongTermModelContractDraft()).toEqual(inserted);
      const changed = secondStore.saveLongTermModelContractDraft({ ...original, chargePolicy: '窗口二的新收费条件', expectedContentDigest: inserted.contentDigest });
      expect(changed.contentDigest).not.toBe(inserted.contentDigest);
      expect(() => firstStore.saveLongTermModelContractDraft({ ...original, retentionPolicy: '窗口一的旧草稿', expectedContentDigest: inserted.contentDigest }))
        .toThrow('long-term-model-contract-version-conflict');
      expect(firstStore.getLongTermModelContractDraft()).toEqual(changed);
      const same = firstStore.saveLongTermModelContractDraft({ supplierName: '合成供应方甲', providerId: 'provider.race', chargePolicy: '窗口二的新收费条件', retentionPolicy: '原保留条件', expectedContentDigest: inserted.contentDigest });
      expect(same).toEqual(changed);
      expect(same.updatedAt).toBe(changed.updatedAt);
      const legacy = firstStore.saveLongTermModelContractDraft({ supplierName: '旧调用', providerId: 'provider.race', chargePolicy: '旧调用条件', retentionPolicy: '旧调用保留' });
      expect(legacy.supplierName).toBe('旧调用');
      expect(longTermModelContractDraftInput().safeParse({ ...original, expectedContentDigest: null }).success).toBe(true);
      expect(longTermModelContractDraftInput().safeParse({ ...original, expectedContentDigest: 'x' }).success).toBe(false);
    } finally {
      firstStore.close(); secondStore.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('keeps the preview draft in memory and labels it synthetic-only', async () => {
    const fixture = createFixtureAdapter();
    const before = await fixture.getWorkspace();
    expect(before.longTermServiceContractDraft).toBeNull();
    await expect(fixture.saveLongTermModelContractDraft({ supplierName: '服务方', providerId: ' provider.example', chargePolicy: '条件', retentionPolicy: '保留' })).rejects.toThrow('invalid-provider-id');
    await expect(fixture.saveLongTermModelContractDraft({ supplierName: '服务方', providerId: 'provider.example', chargePolicy: '条件', retentionPolicy: '保留', extra: 'reject' })).rejects.toThrow('invalid-long-term-model-contract-draft');
    expect((await fixture.getWorkspace()).longTermServiceContractDraft).toBeNull();
    const draft = await fixture.saveLongTermModelContractDraft({
      supplierName: '合成预览服务方', providerId: 'preview.provider',
      chargePolicy: '预览计费条件，不代表真实报价',
      retentionPolicy: '预览保留条件，不代表真实服务策略',
      expectedContentDigest: null,
    });
    const after = await fixture.getWorkspace();
    expect(after.longTermServiceContractDraft).toEqual(draft);
    expect(draft).toMatchObject({
      contentScope: 'synthetic_only',
      credentialPolicy: 'local_user_configuration',
      verificationStatus: 'pending_verification',
      approvalStatus: 'pending_approval',
    });
    expect(after.modelTrialPreparations).toEqual(before.modelTrialPreparations);
    expect(after.handoffs).toEqual(before.handoffs);
    expect(after.syntheticOfflineTrial).toEqual(before.syntheticOfflineTrial);
    const sameContent = await fixture.saveLongTermModelContractDraft({ supplierName: ' 合成预览服务方 ', providerId: draft.providerId, chargePolicy: ' 预览计费条件，不代表真实报价 ', retentionPolicy: ' 预览保留条件，不代表真实服务策略 ', expectedContentDigest: null });
    expect(sameContent.contentDigest).toBe(draft.contentDigest);
    await expect(fixture.saveLongTermModelContractDraft({ supplierName: '并发预览服务方', providerId: draft.providerId, chargePolicy: draft.chargePolicy, retentionPolicy: draft.retentionPolicy, expectedContentDigest: null })).rejects.toThrow('long-term-model-contract-version-conflict');
    const changedContent = await fixture.saveLongTermModelContractDraft({ supplierName: draft.supplierName, providerId: draft.providerId, chargePolicy: draft.chargePolicy, retentionPolicy: draft.retentionPolicy + '；发生变化', expectedContentDigest: draft.contentDigest });
    expect(changedContent.contentDigest).not.toBe(draft.contentDigest);
    await expect(fixture.saveLongTermModelContractDraft({ supplierName: draft.supplierName, providerId: draft.providerId, chargePolicy: '过期窗口的收费条件', retentionPolicy: draft.retentionPolicy, expectedContentDigest: draft.contentDigest })).rejects.toThrow('long-term-model-contract-version-conflict');
    const repeatedSameContent = await fixture.saveLongTermModelContractDraft({ supplierName: changedContent.supplierName, providerId: changedContent.providerId, chargePolicy: changedContent.chargePolicy, retentionPolicy: changedContent.retentionPolicy, expectedContentDigest: draft.contentDigest });
    expect(repeatedSameContent).toEqual(changedContent);
    expect((await fixture.getWorkspace()).longTermServiceContractDraft).toEqual(changedContent);
    expect(changedContent.contentDigest).toMatch(/^[a-f0-9]{64}$/);
    const baselineDigest = await longTermModelContractContentDigest({ supplierName: '供应方', providerId: 'provider.example', chargePolicy: '收费条款', retentionPolicy: '保留条款' });
    for (const [field, value] of [['supplierName', '新供应方'], ['providerId', 'provider.changed'], ['chargePolicy', '新收费条款'], ['retentionPolicy', '新保留条款']]) {
      expect(await longTermModelContractContentDigest({ supplierName: '供应方', providerId: 'provider.example', chargePolicy: '收费条款', retentionPolicy: '保留条款', [field]: value })).not.toBe(baselineDigest);
    }
    const markup = renderToStaticMarkup(React.createElement(LongTermServiceContractPanel, {
      draft: changedContent, preview: true, busy: false, onSave: async () => changedContent,
    }));
    expect(markup).toContain('预览仅在当前页面暂存这些条件');
    expect(markup).toContain('仅限测试内容');
    expect(markup).toContain('已保存核对凭证');
    expect(markup).toContain(changedContent.contentDigest);
    expect(markup).toContain(changedContent.supplierName);
    expect(markup).toContain('获批后也只允许使用测试内容');
    expect(markup).toContain('凭据请留在服务商本地配置中');
    expect(markup).toContain('待核实 / 待批准');
    expect(markup).toContain('勿在此填写凭据、真实资料、提示词或接口密钥');
    expect(markup).not.toContain('API Key</label>');
    const legacyDraft = { ...changedContent }; delete legacyDraft.contentDigest; delete legacyDraft.contentDigestVersion;
    const legacyMarkup = renderToStaticMarkup(React.createElement(LongTermServiceContractPanel, { draft: legacyDraft, preview: true, busy: false }));
    expect(legacyMarkup).not.toContain('确认本次试用所用条件');
    expect(legacyMarkup).toContain('供应方名称');
    expect(legacyMarkup).not.toContain('已保存核对凭证（点击选择后可复制）');
  });

  it('keeps preview saves available without Web Crypto and omits the unavailable digest', async () => {
    vi.stubGlobal('crypto', { randomUUID: () => 'synthetic-preview-only-id' });
    try {
      const fixture = createFixtureAdapter();
      const saved = await fixture.saveLongTermModelContractDraft({ supplierName: '合成服务方', providerId: 'preview.service', chargePolicy: '合成费用依据', retentionPolicy: '合成保留依据' });
      expect(saved).toMatchObject({ supplierName: '合成服务方', contentScope: 'synthetic_only' });
      expect(saved.contentDigest).toBeUndefined();
      expect((await fixture.getWorkspace()).longTermServiceContractDraft).toEqual(saved);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not retain a transport response if the Host closes while the fake is pending', async () => {
    let resolve;
    const service = new SyntheticOfflineTrialService({ transport: () => new Promise((done) => { resolve = done; }) });
    const pending = service.run(buildSyntheticOfflineInput());
    await Promise.resolve();
    service.close();
    resolve({ status: 'simulated' });
    await expect(pending).rejects.toThrow('synthetic-offline-session-expired');
    expect(service.latestReceipt).toBeNull();
  });
});
