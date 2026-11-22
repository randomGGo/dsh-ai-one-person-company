import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { WorkbenchStore } from '../src/host/store.mjs';
import { createRequestSlotPool, installWorkbenchLlmRequestScheduler } from '../src/host/llm-request-scheduler.mjs';
import { TaskTelemetryPanel } from '../src/client/TaskTelemetryPanel.jsx';
import { MobileSharingPreviewSummary } from '../src/client/MobileSharingPreview.jsx';

it('persists weighted observed rates from scheduled synthetic SDK streams through Owner preview and task/mobile rendering', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-rate-chain-'));
  let store = new WorkbenchStore(directory, { syntheticExecutionIsolation: () => true });
  let scheduler;
  try {
    const card = store.saveCard({ title: 'Synthetic rate chain', projectName: 'Synthetic rate project' });
    const employee = await store.createAgent({ name: 'Synthetic rate Agent', projectName: 'Synthetic rate project' });
    const handoff = store.createHandoff({ requestId: randomUUID(), goal: 'Synthetic rate chain only', cardId: card.id, agentId: employee.id });
    const requestId = randomUUID();
    expect(store.claimHandoffExecution(handoff.id, requestId).claimed).toBe(true);
    const sessionId = 'synthetic-rate-chain-session';
    store.setHandoffSession(handoff.id, sessionId);
    const authorizationId = 'synthetic-rate-chain-authorization';
    store.db.prepare(`INSERT INTO workbench_native_text_authorizations
      (authorization_id,handoff_id,employee_id,snapshot_digest,instructions_digest,model_selection_json,provider_id,model_id,
        archive_scope_digest,allow_archive_excerpts,target_attribution_scope_digest,target_attribution_scope_json,
        max_model_requests,model_requests,expires_at,revoked_at,issued_at)
      VALUES(?,?,?,?,?,?,?,?,NULL,0,NULL,NULL,2,2,?,NULL,?)`)
      .run(authorizationId, handoff.id, employee.id, 'a'.repeat(64), 'b'.repeat(64),
        JSON.stringify({ source: 'dsh-default', selection: null }), 'synthetic', 'synthetic',
        Date.now() + 60_000, new Date().toISOString());
    store.db.prepare(`UPDATE workbench_handoffs SET execution_status='running',execution_prompt_intent_at=?,
      execution_prompt_intent_authorization_id=?,execution_prompt_intent_session_id=?,execution_prompt_intent_request_id=? WHERE id=?`)
      .run(new Date().toISOString(), authorizationId, sessionId, requestId, handoff.id);

    const actor = { id: sessionId, session: { header: { id: sessionId } } };
    let listener;
    let clock = 0;
    let modelRequest = 0;
    const ctx = {
      inject: (_services, apply) => {
        const cleanup = apply({ agents: { currentInitiator: () => actor, get: (id) => id === sessionId ? actor : null } });
        return { dispose: async () => cleanup() };
      },
      on: (_event, apply) => { listener = apply; return () => {}; },
    };
    scheduler = installWorkbenchLlmRequestScheduler(ctx, store, { pool: createRequestSlotPool(), now: () => clock,
      authorizeModelRequest: async () => {
        clock += 1000;
        return { authorized: true, modelUsageBinding: { authorizationId, handoffId: handoff.id,
          sessionId, requestId, modelRequest: ++modelRequest, provider: 'synthetic', model: 'synthetic' } };
      } });
    for (const [outputTokens, milliseconds] of [[60, 2000], [40, 8000]]) {
      const stream = listener({ provider: 'synthetic', model: 'synthetic' }, () => (async function* () {
        clock += milliseconds;
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens, totalTokens: 10 + outputTokens } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })());
      for await (const _chunk of stream) { /* Synthetic chunks only, no DSH or model provider. */ }
    }
    await scheduler.dispose();
    const expected = { basis: 'dispatch-to-finish-observed', status: 'complete', attemptCount: 2,
      timedAttemptCount: 2, outputTokens: 100, observedMilliseconds: 10_000, tokensPerSecond: 10 };
    const current = store.getHandoff(handoff.id);
    expect(current.execution.telemetry.nativeModelUsage.outputRate).toEqual(expected);
    const preview = store.getMobileSharingPreview();
    expect(preview.snapshot.tasks[0].usage.outputRate).toEqual(expected);
    expect(JSON.stringify(preview)).not.toContain(sessionId);
    expect(JSON.stringify(preview)).not.toContain(authorizationId);
    for (const markup of [renderToStaticMarkup(React.createElement(TaskTelemetryPanel, { handoff: current })),
      renderToStaticMarkup(React.createElement(MobileSharingPreviewSummary, { snapshot: preview.snapshot, coverage: preview.coverage }))]) {
      expect(markup).toContain('10 token/s');
      expect(markup).toContain('含响应等待与消费延迟');
    }
    store.close();
    store = new WorkbenchStore(directory, { syntheticExecutionIsolation: () => true });
    expect(store.getMobileSharingPreview().snapshot.tasks[0].usage.outputRate).toEqual(expected);
  } finally {
    await scheduler?.dispose();
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
