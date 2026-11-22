import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe,it,expect } from 'vitest';
import { StaffingProposalPanel } from '../src/client/StaffingProposalPanel.jsx';
import fs from 'node:fs';
describe('HR recommendation entry',()=>{
 it('uses a voluntary Owner entry and hides itself for older hosts',()=>{
  expect(renderToStaticMarkup(React.createElement(StaffingProposalPanel,{api:{}}))).toBe('');
  const html=renderToStaticMarkup(React.createElement(StaffingProposalPanel,{api:{listStaffingProposals(){throw Error('must not auto-read');}},busy:false}));
  expect(html).toContain('查看待确认建议');expect(html).toContain('先看现有成员能否承担');expect(html).toContain('不会自动创建或启动成员');
 });
 it('keeps the existing unsaved-draft guard and does not invoke save when adopting advice',()=>{
  const src=fs.readFileSync(new URL('../src/client/AgentManagement.jsx',import.meta.url),'utf8');
  const section=src.slice(src.indexOf('<StaffingProposalPanel'),src.indexOf('<AgentTemplateCatalog'));
  expect(section).toContain('onStartCreate(');expect(section).not.toContain('onSave(');expect(section).toContain('projectName:proposal.projectName');
  const shell=fs.readFileSync(new URL('../src/client/Workbench.jsx',import.meta.url),'utf8');
  expect(shell).toContain('if (otherDraft || switchingDirtyAgent)');
 });
});
