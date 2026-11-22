import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { WorkbenchStore } from '../src/host/store.mjs';
import { ensureDefaultOrganization } from '../src/host/default-organization.mjs';
import { ensurePreviewCompanyRoles, PREVIEW_HR_AGENT_ID, PREVIEW_TASK_WORKFLOW_AGENT_ID } from '../src/host/preview-company-roles.mjs';

const stores = [];
const directories = [];

function openStore(stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preview-company-roles-'))) {
  if (!directories.includes(stateDir)) directories.push(stateDir);
  const store = new WorkbenchStore(stateDir);
  stores.push(store);
  ensureDefaultOrganization(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('preview company role presets', () => {
  it('seeds the legacy HR role and task workflow reviewer once, preserving edits and disabled status', () => {
    const first = openStore();
    expect(ensurePreviewCompanyRoles(first)).toEqual({ hr: PREVIEW_HR_AGENT_ID, taskWorkflow: PREVIEW_TASK_WORKFLOW_AGENT_ID });
    const hr = first.org.getAgent(PREVIEW_HR_AGENT_ID);
    const taskWorkflow = first.org.getAgent(PREVIEW_TASK_WORKFLOW_AGENT_ID);
    expect(hr).toMatchObject({ roleLabel: '人力资源', projectName: null, status: 'enabled' });
    expect(taskWorkflow).toMatchObject({ roleLabel: '任务拆分与验收', projectName: null, status: 'enabled' });
    expect(taskWorkflow.description).toContain('不虚构执行结果');
    expect(taskWorkflow.description).toContain('不自动调用模型');

    first.db.prepare("UPDATE agents SET description='用户自定义职责' WHERE id=?").run(PREVIEW_TASK_WORKFLOW_AGENT_ID);
    first.db.prepare("UPDATE agents SET status='disabled' WHERE id=?").run(PREVIEW_HR_AGENT_ID);
    expect(ensurePreviewCompanyRoles(first)).toEqual({ hr: PREVIEW_HR_AGENT_ID, taskWorkflow: PREVIEW_TASK_WORKFLOW_AGENT_ID });
    expect(first.db.prepare('SELECT status FROM agents WHERE id=?').get(PREVIEW_HR_AGENT_ID).status).toBe('disabled');
    expect(first.db.prepare('SELECT description FROM agents WHERE id=?').get(PREVIEW_TASK_WORKFLOW_AGENT_ID).description).toBe('用户自定义职责');
    expect(first.db.prepare("SELECT count(*) AS count FROM agents WHERE role_label='人力资源' AND project_name IS NULL").get().count).toBe(1);

    const stateDir = first.databasePath.replace(/[\\/][^\\/]+$/, '');
    first.close(); stores.splice(stores.indexOf(first), 1);
    const reopened = openStore(stateDir);
    expect(ensurePreviewCompanyRoles(reopened)).toEqual({ hr: PREVIEW_HR_AGENT_ID, taskWorkflow: PREVIEW_TASK_WORKFLOW_AGENT_ID });
    expect(reopened.db.prepare('SELECT status FROM agents WHERE id=?').get(PREVIEW_HR_AGENT_ID).status).toBe('disabled');
    expect(reopened.db.prepare('SELECT description FROM agents WHERE id=?').get(PREVIEW_TASK_WORKFLOW_AGENT_ID).description).toBe('用户自定义职责');
  });
});
