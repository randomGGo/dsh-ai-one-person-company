import { createHash, randomUUID } from 'node:crypto';
import { readAgentTemplateStaffingCatalog } from './agent-template-service.mjs';
import { resolveAgentPresetSkills } from '../shared/agent-preset-skills.mjs';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = reason => { throw new Error(`staffing-proposal-${reason}`); };
function exact(input, keys) {
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) fail('input-invalid');
  const own = Reflect.ownKeys(input);
  if (own.length !== keys.length || own.some(key => !keys.includes(key)
    || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key), 'value'))) fail('input-invalid');
}

export function createStaffingTemplateProposals({ store, isOwnerAction = () => false, previewTemplate = null }) {
  function identity(record, historical = false) {
    const task = store.getHandoff(record.handoffId), agent = store.getEnabledAgentProfile(record.employeeId);
    const seeded = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workbench_preview_company_role_seeds'").get()
      && store.db.prepare("SELECT agent_id FROM workbench_preview_company_role_seeds WHERE role_key='hr'").get();
    const grant = task && store.getNativeTextAuthorization(task.id);
    if (!seeded?.agent_id || seeded.agent_id !== record.employeeId || agent?.roleLabel !== '人力资源' || agent.projectName !== null
      || !task || task.agentId !== record.employeeId || task.snapshot?.agent?.id !== record.employeeId
      || !(historical ? ['starting','running','completed'] : ['starting','running']).includes(task.execution.status) || task.execution.sessionId !== record.sessionId
      || task.execution.requestId !== record.requestId || !grant || grant.revokedAt || grant.expiresAt <= Date.now()
      || !['active','exhausted'].includes(grant.status) || grant.employeeId !== record.employeeId || grant.handoffId !== task.id) fail('task-not-authorized');
    const statuses = historical ? ['starting','running','completed'] : ['starting','running'];
    const usages = store.listAgentSessionUsages(undefined, { sessionId: record.sessionId, statuses })
      .filter(item => item.sessionId === record.sessionId && statuses.includes(item.status));
    if (usages.length !== 1 || usages[0].taskId !== task.id || usages[0].requestId !== record.requestId
      || usages[0].employeeId !== record.employeeId) fail('task-ambiguous');
    const projectName = task.snapshot?.card?.projectName;
    const card = store.getCard(task.cardId ?? task.snapshot?.card?.id);
    if (typeof projectName !== 'string' || !projectName.trim() || !card || card.projectName !== projectName) fail('project-required');
    return { task, projectName, binding: { handoffId: task.id, employeeId: record.employeeId,
      sessionId: record.sessionId, requestId: record.requestId, authorizationId: grant.authorizationId,
      taskDigest: hash({ goal: task.goal, snapshot: task.snapshot }), projectName } };
  }
  function query(record, input, historical = false) {
    exact(input, ['keywords']);
    const { task, projectName, binding } = identity(record, historical);
    if (!Array.isArray(input.keywords) || !input.keywords.length || input.keywords.length > 5
      || input.keywords.some(word => typeof word !== 'string' || word !== word.trim() || word.length < 2 || word.length > 60
        || !task.goal.toLowerCase().includes(word.toLowerCase()))) fail('goal-keywords-required');
    const keywords = [...new Set(input.keywords.map(word => word.toLowerCase()))].sort();
    const positions = store.org.listPositions();
    const skills = store.org.listSkillCatalog().map(({ catalog, ...skill }) =>
      catalog?.status === 'disabled' ? { ...skill, catalog: { status: 'disabled' } } : skill);
    const templates = readAgentTemplateStaffingCatalog(store.db);
    const roster = store.db.prepare(`SELECT id AS agentId,name,description,role_label AS roleLabel,status,position_id AS positionId
      FROM agents WHERE project_name=? AND id<>? ORDER BY id LIMIT 1001`).all(projectName,record.employeeId)
      .map(agent=>({...agent,skillIds:store.db.prepare('SELECT skill_id AS id FROM agent_skills WHERE agent_id=? ORDER BY seq').all(agent.agentId).map(skill=>skill.id)}));
    if(roster.length>1000) fail('project-roster-too-large');
    const matching = text => keywords.filter(word => text.toLowerCase().includes(word));
    const people = roster.map(agent => {
      const position = positions.find(position => position.id === agent.positionId);
      const names = skills.filter(skill => skill.catalog?.status !== 'disabled' && agent.skillIds.includes(skill.id)).map(skill => skill.name);
      const matchedKeywords = matching([agent.name,agent.description,agent.roleLabel,position?.name,...names].filter(Boolean).join('\n'));
      return { agentId:agent.agentId,name:agent.name,status:agent.status,matchedKeywords,
        gaps: keywords.filter(word=>!matchedKeywords.includes(word)),
        advice:agent.status==='enabled'?'优先核对是否可复用现有人员，不新增成员。':'人员当前不可用，须由用户核对状态，不自动恢复。' };
    }).filter(agent=>agent.matchedKeywords.length).sort((a,b)=>(a.status==='enabled'?0:1)-(b.status==='enabled'?0:1)||a.gaps.length-b.gaps.length||a.agentId.localeCompare(b.agentId));
    const matches = templates.map(template=>({template,matchedKeywords:matching([template.name,template.description,...template.skills,template.deliverables].join('\n'))}))
      .filter(item=>item.matchedKeywords.length).sort((a,b)=>b.matchedKeywords.length-a.matchedKeywords.length||a.template.templateId.localeCompare(b.template.templateId));
    const candidates = matches.slice(0,20).map(({template,matchedKeywords})=>({ ...template, matchedKeywords,
      rationale:`模板名称、用途、技能或交付物包含当前目标词：${matchedKeywords.join('、')}。仅为文字匹配，未证明实际胜任。`,
      gaps:keywords.filter(word=>!matchedKeywords.includes(word)),
      ...resolveAgentPresetSkills(template.skills,skills),
      requiresOwnerDecision:true }));
    const result={version:1,binding,keywords,existingPeople:people.slice(0,20),candidates,
      recommendation:people.some(person=>person.status==='enabled'&&person.gaps.length===0)?'reuse-existing-first':'review-gaps-before-adding',
      truncated:people.length>20||matches.length>20,
      gaps:matches.length?[]:['本地目录没有匹配模板，请补充职责或由用户提供配置包。'],
      limitations:['仅比较同项目人员和本地已登记模板；不读取其他项目人员、历史会话或文件。','名称匹配不能证明能力；缺失或重名技能须另行处理。','建议不创建成员，不分配任务，不授予权限，也不调用模型。'],
      createsAgent:false,grantsPermissions:false,startsTask:false,
      catalogDigest:hash(templates),rosterDigest:hash({roster,positions,skills})};
    return {...result,proposalDigest:hash(result)};
  }
  function recheck(record,input) {
    exact(input,['keywords','expectedProposalDigest','templateId','version','digest']);
    const proposal=query(record,{keywords:input.keywords});
    if(typeof input.expectedProposalDigest!=='string'||proposal.proposalDigest!==input.expectedProposalDigest) fail('stale');
    const selected=proposal.candidates.find(candidate=>candidate.templateId===input.templateId&&candidate.version===input.version&&candidate.digest===input.digest);
    if(!selected) fail('template-stale');
    return {version:1,binding:proposal.binding,proposalDigest:proposal.proposalDigest,selected,
      existingPeople:proposal.existingPeople,requiresOwnerDecision:true,createsAgent:false,grantsPermissions:false,startsTask:false};
  }

  const table = 'workbench_staffing_proposals';
  const exists = () => Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  function submit(record,input) {
    // Acquire the writer reservation before any authorization/catalogue read.
    // A second connection must not revoke, drift or insert between check and commit.
    store.db.exec('BEGIN IMMEDIATE');
    try {
    const result = persistSubmission(record,input);
    store.db.exec('COMMIT');
    return result;
    } catch(error) {store.db.exec('ROLLBACK');throw error;}
  }
  function persistSubmission(record,input) {
    recheck(record,input);
    const proposal = query(record,{keywords:input.keywords});
    store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_staffing_proposals (
      id TEXT PRIMARY KEY, binding_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, payload_digest TEXT NOT NULL, created_at TEXT NOT NULL)`);
    const payload={record:{employeeId:record.employeeId,handoffId:record.handoffId,sessionId:record.sessionId,requestId:record.requestId},input,proposal};
    const digest=hash(payload), prior=store.db.prepare('SELECT id FROM workbench_staffing_proposals WHERE binding_key=?').get(digest);
    if(prior) return {proposalId:prior.id,submitted:true,createsAgent:false,grantsPermissions:false,startsTask:false};
    if(store.db.prepare('SELECT count(*) AS n FROM workbench_staffing_proposals').get().n>=1000) fail('inbox-full');
    const id=randomUUID();store.db.prepare('INSERT INTO workbench_staffing_proposals VALUES(?,?,?,?,?)').run(id,digest,JSON.stringify(payload),digest,new Date().toISOString());
    return {proposalId:id,submitted:true,createsAgent:false,grantsPermissions:false,startsTask:false};
  }
  const owner=()=>{if(!isOwnerAction()) fail('owner-required');};
  function load(id) {
    if(typeof id!=='string'||id.length>100||!exists()) fail('not-found');
    const row=store.db.prepare('SELECT * FROM workbench_staffing_proposals WHERE id=?').get(id);
    if(!row) fail('not-found');const payload=JSON.parse(row.payload_json);
    if(hash(payload)!==row.payload_digest||row.binding_key!==row.payload_digest) fail('integrity-mismatch');
    return {...row,payload};
  }
  function previewStaffingProposal(input) {
    owner();exact(input,['proposalId']);const row=load(input.proposalId), saved=row.payload;
    const current=query(saved.record,{keywords:saved.input.keywords},true);
    if(current.proposalDigest!==saved.proposal.proposalDigest) fail('stale');
    const selected=current.candidates.find(item=>item.templateId===saved.input.templateId&&item.version===saved.input.version&&item.digest===saved.input.digest);
    if(!selected||!previewTemplate) fail('template-stale');
    const template=previewTemplate({templateId:selected.templateId,version:selected.version,expectedDigest:selected.digest});
    return {proposalId:row.id,previewDigest:hash({payloadDigest:row.payload_digest,proposalDigest:current.proposalDigest}),
      sourceGoal:store.getHandoff(current.binding.handoffId).goal,projectName:current.binding.projectName,existingPeople:current.existingPeople,selected,profile:template.preset.profile,
      recommendation:current.recommendation,createsAgent:false,grantsPermissions:false,startsTask:false};
  }
  const ownerActions=Object.freeze({
    listStaffingProposals(input) {
      owner();exact(input,[]);if(!exists()) return [];
      return store.db.prepare('SELECT id FROM workbench_staffing_proposals ORDER BY created_at DESC,id LIMIT 100').all().map(({id})=>{
        const {payload,created_at}=load(id);return {proposalId:id,createdAt:created_at,projectName:payload.proposal.binding.projectName,
          handoffId:payload.record.handoffId,templateName:payload.proposal.candidates.find(item=>item.templateId===payload.input.templateId)?.name??'模板建议'};
      });
    },previewStaffingProposal,
    confirmStaffingProposalDraft(input) {
      owner();exact(input,['proposalId','expectedPreviewDigest','confirmed']);if(input.confirmed!==true) fail('confirmation-required');
      const current=previewStaffingProposal({proposalId:input.proposalId});
      if(current.previewDigest!==input.expectedPreviewDigest) fail('stale');
      return current;
    }
  });
  return Object.freeze({ query, recheck, submit, ownerActions, allows(record) { try { identity(record); return true; } catch { return false; } } });
}
