import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createDesktopProduct } from '../src/host/desktop-product.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createPreviewApi } from '../src/preview/api.mjs';
import { createFixtureAdapter } from '../src/preview/fixture.mjs';
import { REFERENCE_SUGGESTION_PAGE_SIZE as PAGE_SIZE } from '../src/shared/reference-suggestions.mjs';

const directories = [];
const resources = [];

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-reference-suggestions-'));
  directories.push(root);
  return root;
}

afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) await resource.close();
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function proposal(cardId, source = { kind: 'public', location: 'https://github.com/Example/Work/blob/fixed/docs/checks.md#L3-L7' }) {
  return {
    cardId, source, title: '保留  QA 检查结果', rationale: '让接手者能回查上一次验证。',
    evidence: '合成调研里的检查说明，仅作为候选。', verificationCost: '使用本地样例，预计半小时。',
  };
}

it('reuses project-scoped GitHub suggestions and preserves ordered Owner feedback without creating tasks', async () => {
  const stateDir = path.join(tempRoot(), 'state');
  const store = new WorkbenchStore(stateDir);
  resources.push(store);
  ensureDefaultOrganization(store);
  const product = await createDesktopProduct({ store, stateDir });
  resources.push(product);
  const first = store.saveCard({ title: '项目交付', projectName: '合成项目甲' });
  const second = store.saveCard({ title: '资料治理', projectName: '合成项目乙' });
  const call = (method, input) => product.invokeOwnerAction(method, [input]);
  expect(product.capabilities.referenceSuggestionsCapability).toBe(true);
  expect(() => product.actions.listReferenceSuggestions({})).toThrow('reference-suggestions-owner-required');
  await expect(product.actions.createReferenceSuggestion(proposal(first.id))).rejects.toThrow('reference-suggestions-owner-required');
  await expect(call('createReferenceSuggestion', proposal(first.id, { kind: 'public', location: 'https://localhost/work' }))).rejects.toThrow('reference-suggestion-source-invalid');
  await expect(call('createReferenceSuggestion', proposal(first.id, { kind: 'public', location: 'https://github.com/Example/Work?token=synthetic' }))).rejects.toThrow('reference-suggestion-source-invalid');

  const handoffCount = store.listHandoffs().length;
  const { suggestion, duplicate } = await call('createReferenceSuggestion', proposal(first.id));
  expect(duplicate).toBe(false);
  expect(suggestion).toMatchObject({ status: 'pending', revision: 0, projectName: '合成项目甲', source: proposal(first.id).source });
  const replayInput = { ...proposal(first.id, { kind: 'public', location: 'https://github.com/example/work.git/' }), title: '保留 qa 检查结果', evidence: '不同文案' };
  expect(await call('createReferenceSuggestion', replayInput)).toEqual({ suggestion, duplicate: true });
  expect((await call('createReferenceSuggestion', proposal(second.id))).suggestion.id).not.toBe(suggestion.id);
  expect((await call('createReferenceSuggestion', { ...proposal(first.id), title: '展示测试环境' })).duplicate).toBe(false);

  const defer = { id: suggestion.id, expectedRevision: 0, status: 'deferred', note: '先完成交付链。' };
  const deferred = call('recordReferenceSuggestionFeedback', defer);
  expect(deferred).toMatchObject({ status: 'deferred', revision: 1, latestFeedback: defer.note });
  expect(call('recordReferenceSuggestionFeedback', defer)).toEqual(deferred);
  expect(() => call('recordReferenceSuggestionFeedback', { ...defer, status: 'adopted' })).toThrow('reference-suggestion-version-changed');
  expect(call('listReferenceSuggestions', { cardId: first.id, status: 'deferred' }).items).toEqual([deferred]);
  const accept = { ...defer, expectedRevision: 1, status: 'adopted', note: '已核候选适用范围。' };
  const adopted = call('recordReferenceSuggestionFeedback', accept);
  expect(call('recordReferenceSuggestionFeedback', defer)).toEqual(adopted);
  expect(call('listReferenceSuggestionFeedback', { id: suggestion.id }).items).toMatchObject([
    { status: 'adopted', revision: 2, note: accept.note },
    { status: 'deferred', revision: 1, note: defer.note },
  ]);
  const pinnedRevision = PAGE_SIZE + 2;
  for (let previous = adopted.revision; previous <= pinnedRevision; previous++) {
    call('recordReferenceSuggestionFeedback', { ...accept, expectedRevision: previous, note: `合成版本 ${previous + 1}` });
  }
  const pinned = call('listReferenceSuggestionFeedback', { id: suggestion.id, beforeRevision: pinnedRevision + 1 });
  expect(pinned.items.map(entry => entry.revision)).toEqual(Array.from({ length: PAGE_SIZE }, (_, index) => pinnedRevision - index));
  expect(pinned.nextBeforeRevision).toBe(3);
  const older = call('listReferenceSuggestionFeedback', { id: suggestion.id, beforeRevision: pinned.nextBeforeRevision });
  expect(older.items.map(entry => entry.revision)).toEqual([2, 1]);
  expect(older.nextBeforeRevision).toBeNull();
  expect(call('listReferenceSuggestionFeedback', { id: suggestion.id }).items[0].revision).toBe(pinnedRevision + 1);
  const archived = store.setCardArchived({ cardId: first.id, archived: true, expectedUpdatedAt: first.updatedAt });
  const newProposal = { ...proposal(first.id), title: '归档期间的新建议' };
  await expect(call('createReferenceSuggestion', newProposal)).rejects.toThrow('reference-suggestion-card-archived');
  const archivedSuggestion = call('listReferenceSuggestions', { id: suggestion.id }).items[0];
  expect(archivedSuggestion).toMatchObject({ cardAvailable: true, cardArchived: true, revision: pinnedRevision + 1 });
  expect(await call('createReferenceSuggestion', replayInput)).toEqual({ suggestion: archivedSuggestion, duplicate: true });
  expect(call('listReferenceSuggestionFeedback', { id: suggestion.id }).items[0].revision).toBe(pinnedRevision + 1);
  store.setCardArchived({ cardId: first.id, archived: false, expectedUpdatedAt: archived.updatedAt });
  expect((await call('createReferenceSuggestion', newProposal)).suggestion).toMatchObject({ cardArchived: false, cardId: first.id });
  expect(call('listReferenceSuggestions', { id: suggestion.id }).items[0]).toMatchObject({ cardArchived: false, revision: pinnedRevision + 1 });
  store.deleteCard(first.id);
  expect(call('listReferenceSuggestions', { id: suggestion.id }).items).toMatchObject([{ status: 'adopted', cardAvailable: false, cardArchived: false, cardTitle: first.title }]);
  expect(() => call('recordReferenceSuggestionFeedback', { ...accept, expectedRevision: pinnedRevision + 1, status: 'pending' })).toThrow('reference-suggestion-card-unavailable');
  expect(store.listHandoffs()).toHaveLength(handoffCount);
});

it('verifies archive references in the current binding and keeps the preview write path same-origin', async () => {
  const root = tempRoot();
  const archive = path.join(root, 'archive');
  const relativePath = '02-项目档案/调研样例.md';
  fs.mkdirSync(path.join(archive, '02-项目档案'), { recursive: true });
  fs.writeFileSync(path.join(archive, relativePath), '# 隔离档案样例', 'utf8');
  const stateDir = path.join(root, 'state');
  const store = new WorkbenchStore(stateDir);
  resources.push(store);
  ensureDefaultOrganization(store);
  const card = store.saveCard({ title: '合成卡片', projectName: '合成项目' });
  const product = await createDesktopProduct({ store, stateDir });
  resources.push(product);
  await product.archiveWorkspace.bindArchiveLocation(archive);
  const { bindingId } = await product.archiveWorkspace.getArchiveLocation();
  const source = { kind: 'archive', location: relativePath, bindingId };
  const create = (candidateSource) => product.invokeOwnerAction('createReferenceSuggestion', [proposal(card.id, candidateSource)]);
  await expect(create({ ...source, bindingId: 'superseded-binding' })).rejects.toThrow('reference-suggestion-archive-changed');
  await expect(create({ ...source, location: '../outside.md' })).rejects.toThrow('reference-suggestion-source-invalid');
  await expect(create({ ...source, location: '02-项目档案/找不到的文件.md' })).rejects.toThrow('reference-suggestion-source-invalid');
  expect((await create(source)).suggestion.source).toEqual(source);

  const api = await createPreviewApi({ WorkbenchStore, fixtureFactory: createFixtureAdapter, stateDir: path.join(root, 'preview'), localTextExecutionEnv: {} });
  resources.push(api);
  const { cards, referenceSuggestionsCapability } = await api.call('getWorkspace', []);
  expect(referenceSuggestionsCapability).toBe(true);
  await expect(api.call('createReferenceSuggestion', [proposal(cards[0].id)])).rejects.toThrow('same-origin-preview-required');
  const { suggestion } = await api.callFromSameOriginPreview('createReferenceSuggestion', [proposal(cards[0].id)]);
  expect((await api.callFromSameOriginPreview('listReferenceSuggestions', [{ id: suggestion.id }])).items).toEqual([suggestion]);
});
