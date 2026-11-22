import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { WorkbenchStore } from '../src/host/store.mjs';
import { createTopicCandidateHandoffService } from '../src/host/topic-candidate-handoff.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { createGoalWorkflowService } from '../src/host/goal-workflow.mjs';
import { createGoalWorkflowTools } from '../src/host/goal-workflow-tools.mjs';

const directories = [];
const stores = [];

function openStore() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-topic-candidate-'));
  directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('topic candidate task adoption', () => {
  it('creates one manual task for a pending candidate and reads its durable link back', async () => {
    const store = openStore();
    ensureDefaultOrganization(store);
    const agent = await store.createAgent({ name: '主题评估执行者', description: '手动评估主题' });
    let card = store.saveCard({ title: '内容评估卡', projectName: 'AI一人公司', description: '候选评估', responsibleAgentId: agent.id });
    card = store.saveCard({ ...card, responsibleAgentId: agent.id });
    const id = randomUUID();
    store.db.prepare(`INSERT INTO workbench_topic_candidates
      (id,topic,topic_key,title,title_key,status,sources_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'pending_evaluation',?,?,?)`)
      .run(id, '单个主题', 'single topic', '候选标题', 'candidate title', JSON.stringify([{ sourceType: 'synthetic', sourceTitle: '合成示例', sourceKey: 'synthetic:test' }]), new Date().toISOString(), new Date().toISOString());
    const service = createTopicCandidateHandoffService(store);
    const handoff = service.create(id, card.id);
    expect(handoff).toMatchObject({ cardId: card.id, agentId: agent.id, execution: { status: 'pending' } });
    expect(handoff.goal.length).toBeLessThan(500);
    expect(handoff.goal).toContain('read-topic-candidate');
    expect(handoff.goal).not.toContain('单个主题');
    expect(service.getHandoff(id).id).toBe(handoff.id);
    expect(service.getCandidateForHandoff(handoff.id)).toMatchObject({ candidateId: id, handoffId: handoff.id,
      topic: '单个主题', title: '候选标题', sources: [{ sourceType: 'synthetic', sourceTitle: '合成示例', sourceKey: 'synthetic:test' }] });
    expect(service.create(id, card.id).id).toBe(handoff.id);
    const other = store.saveCard({ title: '另一张卡', projectName: 'AI一人公司', responsibleAgentId: agent.id });
    expect(() => service.create(id, other.id)).toThrow('topic-candidate-already-adopted');
    expect(Number(store.db.prepare('SELECT COUNT(*) AS count FROM workbench_topic_candidate_handoffs').get().count)).toBe(1);
  });

  it('lets only the current adopted task read its linked candidate through the native tool', async () => {
    const store = openStore();
    ensureDefaultOrganization(store);
    const agentProfile = await store.createAgent({ name: '来源核验员', description: '读取已采纳来源' });
    const card = store.saveCard({ title: '有界采纳卡', projectName: 'AI一人公司', description: '合成用', responsibleAgentId: agentProfile.id });
    const candidateId = randomUUID();
    store.db.prepare(`INSERT INTO workbench_topic_candidates
      (id,topic,topic_key,title,title_key,status,sources_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'pending_evaluation',?,?,?)`)
      .run(candidateId, '单主题', 'one topic', '候选项', 'candidate', JSON.stringify([{ sourceType: 'synthetic', sourceTitle: '登记来源', excerpt: '合成摘要' }]), new Date().toISOString(), new Date().toISOString());
    const candidateService = createTopicCandidateHandoffService(store);
    const handoff = candidateService.create(candidateId, card.id);
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_session_id='topic-session',execution_request_id='topic-request' WHERE id=?`).run(handoff.id);
    const definitions = new Map();
    let agent;
    agent = { id: 'topic-session', session: { id: 'topic-session' }, ctx: { tools: {
      modeFor: () => 'native', register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); },
      get: (name, owner) => owner === agent ? definitions.get(name) : undefined,
    } } };
    const tool = createGoalWorkflowTools({ store, goalWorkflow: createGoalWorkflowService(store), topicCandidateHandoff: candidateService,
      agentRegistry: { get: (id) => id === agent.id ? agent : null }, defineTool: (definition) => definition });
    const remove = tool.install(agent, handoff.id, 'topic-request');
    const definition = definitions.get('workbench_manage_goal_workflow');
    const result = JSON.parse((await definition.execute({ operation: 'read-topic-candidate' }, { agent, name: definition.name })).result);
    expect(result).toMatchObject({ candidateId, handoffId: handoff.id, topic: '单主题', sources: [{ sourceTitle: '登记来源' }] });
    await expect(definition.execute({ operation: 'read-topic-candidate', candidateId: 'other-candidate' }, { agent, name: definition.name }))
      .rejects.toThrow('topic-candidate-reader-unavailable');
    remove();
  });

  it('pages all registered sources without imposing a candidate-wide source-count cap', async () => {
    const store = openStore();
    ensureDefaultOrganization(store);
    const agent = await store.createAgent({ name: '多来源评估员', description: '合并来源后逐页核验' });
    const card = store.saveCard({ title: '多来源卡', projectName: 'AI一人公司', description: '', responsibleAgentId: agent.id });
    const candidateId = randomUUID();
    const sources = Array.from({ length: 41 }, (_, index) => ({ sourceType: 'synthetic', sourceTitle: `来源${index + 1}`, sourceKey: `source:${index + 1}` }));
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO workbench_topic_candidates
      (id,topic,topic_key,title,title_key,status,sources_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'pending_evaluation',?,?,?)`)
      .run(candidateId, '多来源主题', 'many sources', '多来源候选', 'many source candidate', JSON.stringify(sources), now, now);
    const service = createTopicCandidateHandoffService(store);
    const handoff = service.create(candidateId, card.id);
    expect(service.getCandidateForHandoff(handoff.id)).toMatchObject({ totalSources: 41, offset: 0, nextOffset: 5, sources: sources.slice(0, 5) });
    expect(service.getCandidateForHandoff(handoff.id, { offset: 40, limit: 5 })).toMatchObject({ totalSources: 41, offset: 40, nextOffset: null, sources: [sources[40]] });
  });
});
