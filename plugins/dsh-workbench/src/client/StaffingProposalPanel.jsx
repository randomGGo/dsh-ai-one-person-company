import { createStaffingRequestRunner } from './staffing-request-runner.mjs';
import { inspectAgentPresetSkills } from '../shared/agent-preset-skills.mjs';
import React, { useEffect, useRef, useState } from 'react';

export function PresetSkillReferences({ names = [], skills = [], unresolvedSkills = [], requiresSkillSelection = false }) {
  if (!names.length && !unresolvedSkills.length) return <p>技能引用为空，可直接继续。</p>;
  const references = inspectAgentPresetSkills(names, skills);
  const groups = [['matched', requiresSkillSelection ? '可在草稿中选择的本机技能' : '将引用的本机技能'], ['missing', '本机缺少的技能'], ['ambiguous', '本机重名的技能'], ['disabled', '已停用的本机技能']];
  return <div aria-label="技能引用" className="staffing-proposal-checks">
    {groups.map(([status, label]) => {
      const items = references.filter(reference => reference.status === status).map(reference => reference.name);
      return items.length > 0 && <p key={status}><b>{label}</b> · {items.join('、')}</p>;
    })}
    {!names.length && <p>待核对技能 · {unresolvedSkills.join('、')}</p>}
    {(unresolvedSkills.length > 0 || references.some(reference => reference.status !== 'matched')) && <p>这里按工作台已登记的技能名称匹配。可在「岗位与技能配置」登记并保存技能，再回草稿选择。技能也可留空。</p>}
  </div>;
}

export function StaffingProposalPreview({ preview, busy, pending, onConfirm, onClose, skills }) {
  const people = preview.existingPeople.filter(person => person.status === 'enabled');
  return <section className="staffing-proposal-preview" aria-label="待确认的人事建议">
    <div className="staffing-proposal-context">
      <p className="staffing-proposal-label">先看现有成员</p>
      <p>{people.map(person => person.name).join('、') || '暂未找到文字匹配的可用成员'}。请核对实际能力。</p>
    </div>
    <dl className="staffing-proposal-facts">
      <div><dt>要完成什么</dt><dd>{preview.sourceGoal}</dd></div>
      <div><dt>推荐模板</dt><dd><strong>{preview.selected.name}</strong><span className="staffing-proposal-version">版本 {preview.selected.version}</span></dd></div>
      {preview.selected.templateId && <div><dt>模板来源</dt><dd>{preview.selected.source?.kind === 'builtin' ? '内置' : '本机模板库'} · <code>{preview.selected.templateId}</code></dd></div>}
      <div><dt>推荐原因</dt><dd>{preview.selected.rationale}</dd></div>
    </dl>
    <div className="staffing-proposal-checks">
      {skills ? <PresetSkillReferences names={preview.profile.skills} skills={skills} unresolvedSkills={preview.selected.unresolvedSkills} />
        : <p>待核对技能：{preview.selected.unresolvedSkills.join('、') || '无'}。缺少或同名技能需确认，不会自动安装技能。</p>}
      {preview.projectName && <p>草稿项目 · {preview.projectName}</p>}
      <p>尚未匹配的需求：{preview.selected.gaps.join('、') || '无'}。文字匹配不代表能完成任务。</p>
    </div>
    <details><summary>查看职责与指令</summary><pre className="agent-skill-public-preview">{preview.profile.instructions}</pre></details>
    <p className="staffing-proposal-boundary">确认后仅打开可编辑草稿；修改并点击保存才添加成员，不授予资料或执行权限。</p>
    <div className="staffing-proposal-actions">
      <button type="button" className="button button-primary" disabled={busy || pending} onClick={onConfirm}>确认，调整成员草稿</button>
      <button type="button" className="button" disabled={pending} onClick={onClose}>暂不采用</button>
    </div>
  </section>;
}

// This panel only opens a local editable draft. Saving remains a separate Owner action.
export function StaffingProposalPanel({ api, busy, onDraft, skills }) {
  const [items,setItems]=useState([]),[loaded,setLoaded]=useState(false),[preview,setPreview]=useState(null),[pending,setPending]=useState(false),[error,setError]=useState('');
  const runner=useRef(null),mounted=useRef(true),locked=useRef(false),latest=useRef({onDraft,busy});
  if(!runner.current)runner.current=createStaffingRequestRunner();
  latest.current={onDraft,busy};
  useEffect(()=>{mounted.current=true;if(!runner.current)runner.current=createStaffingRequestRunner();return()=>{mounted.current=false;runner.current.dispose();runner.current=null;locked.current=false;};},[]);
  const run=async(action)=>{
    if(locked.current||busy)return;
    locked.current=true;const activeRunner=runner.current;setPending(true);setError('');
    try {await activeRunner.run(action,result=>result?.());}
    catch {if(mounted.current&&runner.current===activeRunner){setPreview(null);setError('建议可能已变化或暂时无法读取，请重新查看。未创建成员。');}}
    finally{if(mounted.current&&runner.current===activeRunner){locked.current=false;setPending(false);}}
  };
  if(typeof api?.listStaffingProposals!=='function') return null;
  return <section className="agent-recommendation staffing-proposal-panel" aria-label="人事建议" aria-busy={pending}>
    <h4>人事建议</h4><p className="staffing-proposal-intro">先看现有成员能否承担，再决定是否添加。这里不会自动创建或启动成员。</p>
    <button type="button" className="button" disabled={busy||pending} onClick={()=>run(async()=>{const next=await api.listStaffingProposals({});return()=>{setItems(next);setLoaded(true);setPreview(null);};})}>查看待确认建议</button>
    {loaded&&!items.length&&<p className="staffing-proposal-empty" role="status">暂时没有待确认建议。</p>}
    <div className="staffing-proposal-list">
      {items.map(item=><div className="staffing-proposal-row" key={item.proposalId}>
        <div className="staffing-proposal-row-copy"><strong>{item.templateName}</strong><span>{item.projectName}</span></div>
        <button type="button" className="button" aria-label={`核对建议：${item.projectName} · ${item.templateName}`} disabled={busy||pending} onClick={()=>run(async()=>{const next=await api.previewStaffingProposal({proposalId:item.proposalId});return()=>setPreview(next);})}>核对建议</button>
      </div>)}
    </div>
    {preview&&<StaffingProposalPreview preview={preview} busy={busy} pending={pending} skills={skills}
      onConfirm={()=>run(async()=>{const next=await api.confirmStaffingProposalDraft({proposalId:preview.proposalId,expectedPreviewDigest:preview.previewDigest,confirmed:true});return()=>{if(!latest.current.busy && latest.current.onDraft(next))setPreview(null);};})}
      onClose={()=>setPreview(null)} />}
    {pending&&<p className="staffing-proposal-status" role="status">正在核对…</p>}{error&&<p className="staffing-proposal-error" role="alert">{error}</p>}
  </section>;
}
