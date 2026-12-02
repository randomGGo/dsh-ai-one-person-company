import React, { useEffect, useRef, useState } from 'react';
import { CEO_DECISION_LABELS, normalizeCeoGoalPlan } from '../shared/ceo-goal-plan.mjs';
import { businessWorkflowTemplateForGoal } from '../shared/business-workflow-templates.mjs';
import { canAssignCardAgent } from '../shared/saved-goal.mjs';
import { DEFAULT_CEO_AGENT_ID } from '../shared/default-organization.mjs';
import { GOAL_WORKFLOW_MAX_STEPS } from '../shared/goal-workflow-acceptance.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import { nativeTextAuthorizationStatus } from './actions.mjs';

export function CeoGoalPlan({ adapter, target, agents, busy, canRequest, savedDraft, onDraftChange, onStaffing, onApplied }) {
  const { id: targetId } = target;
  const [planState, setPlanState] = useState(null);
  const [scopePreview, setScopePreview] = useState(null);
  const [clarification, setClarification] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const applyAttempt = useRef(null);
  const mounted = useRef(false);
  const previewHeading = useRef(null);
  const planHeading = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    mounted.current = true;
    readWithDeadline(() => adapter.getCeoGoalPlan({ targetId }), controller).then(value => {
      if (!controller.signal.aborted) setPlanState(value);
    }, () => {
      if (!controller.signal.aborted) setError('暂时无法读取 CEO 方案，可重试或手动安排。');
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [adapter, targetId]);

  useEffect(() => {
    if (planState?.status !== 'working') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      readWithDeadline(() => adapter.getCeoGoalPlan({ targetId }), controller).then(value => {
        if (!controller.signal.aborted) setPlanState(value);
      }, () => {
        if (!controller.signal.aborted) setError('暂时无法读取方案进度，请核对当前请求。');
      });
    }, 2500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [adapter, planState, targetId]);

  useEffect(() => { if (scopePreview) previewHeading.current?.focus(); }, [scopePreview]);
  useEffect(() => {
    if (['ready', 'clarification', 'question', 'stale', 'unconfirmed'].includes(planState?.status)) planHeading.current?.focus();
  }, [planState?.status]);

  async function operate(action) {
    if (busy || lock.current) return;
    lock.current = true;
    setWorking(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(message(cause)); }
    finally { lock.current = false; setWorking(false); }
  }

  async function check() {
    const result = await readWithDeadline(() => adapter.getCeoGoalPlan({ targetId }));
    setPlanState(result);
    return result;
  }

  async function prepare(retry = false, confirmedRewriteDigest = null) {
    setScopePreview(null);
    const state = await readWithDeadline(() => adapter.prepareCeoGoalPlan({ targetId,
      ...(retry && { previousHandoffId: planState.handoffId, clarification: confirmedRewriteDigest ? '' : clarification.trim(),
        ...(confirmedRewriteDigest && { confirmedRewriteDigest }) }) }));
    setPlanState(state);
    if (state.status !== 'prepared') return;
    const preview = await readWithDeadline(() => adapter.getNativeTextAuthorizationPreview({ handoffId: state.handoffId }));
    setScopePreview(preview);
  }

  async function requestPlan() {
    const handoffId = planState.handoffId;
    const current = await check();
    if (current.handoffId !== handoffId || current.status !== 'prepared') {
      setScopePreview(null);
      return;
    }
    const previous = await readWithDeadline(() => adapter.getNativeTextAuthorization(handoffId));
    if (nativeTextAuthorizationStatus(previous) !== 'active') {
      await readWithDeadline(() => adapter.issueNativeTextAuthorization({ handoffId,
        expectedPreviewDigest: scopePreview.previewDigestWithoutArchive, expiresAt: Date.now() + 600_000,
        maxModelRequests: 1, allowArchiveExcerpts: false, allowDshFileTools: false }));
    } else if (previous.provider !== scopePreview.provider || previous.model !== scopePreview.model
      || previous.maxModelRequests !== 1 || previous.allowArchiveExcerpts || previous.allowDshFileTools
      || previous.snapshotDigest !== scopePreview.snapshotDigest) {
      throw new Error('ceo-plan-authorization-changed');
    }
    setScopePreview(null);
    try { await readWithDeadline(() => adapter.executeHandoff(handoffId)); }
    catch (cause) {
      const result = await check();
      if (['prepared', 'stale'].includes(result.status)) throw cause;
      return;
    }
    await check();
  }

  const ready = planState?.status === 'ready';
  const proposed = ready ? planState.proposal : null;
  const draft = proposed && savedDraft?.digest === planState.proposalDigest ? savedDraft.plan : proposed;
  const chosen = draft?.kind === 'existing' ? planState.scope.cards.find(card => card.id === draft.cardId) : null;
  const projectName = chosen?.projectName ?? (draft?.kind === 'new' ? draft.projectName?.trim() : null);
  const owners = agents.filter(agent => agent.id !== DEFAULT_CEO_AGENT_ID && canAssignCardAgent(agent, projectName));
  const sameStaffingScope = draft && draft.kind === proposed.kind && (draft.kind === 'existing'
    ? draft.cardId === proposed.cardId : projectName === proposed.projectName);
  const staffedOwnerId = sameStaffingScope ? planState.staffedOwnerId : null;
  const ownerId = chosen?.responsibleAgentId || draft?.ownerId || staffedOwnerId;
  const owner = owners.find(agent => agent.id === ownerId);
  const edit = patch => onDraftChange({ digest: planState.proposalDigest, plan: { ...draft, ...patch } });
  const editStep = (index, patch) => edit({ steps: draft.steps.map((step, ordinal) => ordinal === index ? { ...step, ...patch } : step) });
  const blocked = busy || working;
  let validPlan = null;
  if (draft && owner && (draft.kind === 'new' || chosen)) {
    try { validPlan = normalizeCeoGoalPlan({ ...draft, ownerId, steps: draft.steps.map(step =>
      step.requiredFiles ? { ...step, requiredFiles: step.requiredFiles.map(file => file.trim()).filter(Boolean) } : step) }); }
    catch { /* Keep the current draft editable. */ }
  }
  const button = (label, onClick, disabled = false) =>
    <button type="button" className="button button-primary" disabled={blocked || disabled} onClick={onClick}>{label}</button>;
  const retryable = ['clarification', 'question', 'failed', 'invalid', 'stale'].includes(planState?.status);
  const decision = planState?.status === 'question' ? planState.proposal.decision : null;
  const template = businessWorkflowTemplateForGoal(target.goal);
  const apply = (event) => {
    const trigger = event.currentTarget;
    return operate(async () => {
      const key = JSON.stringify([planState.proposalDigest, validPlan]);
      if (applyAttempt.current?.key !== key) applyAttempt.current = { key, requestId: globalThis.crypto.randomUUID() };
      const { requestId } = applyAttempt.current;
      let receipt;
      try {
        receipt = await readWithDeadline(() => adapter.applyCeoGoalPlan({
          targetId, handoffId: planState.handoffId, proposalDigest: planState.proposalDigest, requestId, plan: validPlan,
        }));
      } catch (cause) {
        const result = await check();
        if (result.status !== 'applied' || result.receipt?.requestId !== requestId) throw cause;
        receipt = result.receipt;
      }
      if (receipt?.targetId !== targetId || !receipt?.firstTaskId) throw new Error('ceo-plan-receipt-invalid');
      setPlanState({ status: 'applied', receipt });
      if (mounted.current) await onApplied(receipt, trigger);
    });
  };

  return <section className="ceo-goal-plan" aria-label="CEO 交办方案">
    <h3 data-ceo-plan-heading tabIndex={-1} ref={planHeading}>CEO 交办方案</h3>
    {error && <p className="notice notice-error" role="alert">{error}</p>}
    {!planState && !error && <p role="status">正在读取方案…</p>}
    {!planState && error && button('重新读取方案', () => operate(check))}
    {(planState?.status === 'idle' || planState?.status === 'prepared' && !scopePreview) && <>
      <p>先核对拟案范围。CEO 会建议归属、负责人和验收步骤。</p>
      {button('请 CEO 拟方案', () => operate(() => prepare()))}
    </>}
    {planState?.status === 'prepared' && scopePreview && <section aria-label="CEO 拟案授权范围">
      <h4 tabIndex={-1} ref={previewHeading}>核对本次拟案范围</h4>
      <p>模型 · {scopePreview.provider}/{scopePreview.model}　请求上限 · 1 次　有效期 · 10 分钟</p>
      <p>发送本目标、澄清内容、候选卡片与成员摘要。档案正文、文件及业务工具关闭。</p>
      {!canRequest && <p role="status">DSH 模型或本次请求校验尚未就绪。你可以保留目标并手动安排。</p>}
      <details><summary>查看发送的数据</summary>
        <p>{target.goal}</p>
        {planState.scope.confirmedRewrite && <section aria-label="已确认的需求改写">
          <p>已确认的目标 · {planState.scope.confirmedRewrite.goal}</p>
          <ul>{[...planState.scope.confirmedRewrite.deliverables, ...planState.scope.confirmedRewrite.acceptance,
            ...planState.scope.confirmedRewrite.constraints].map((item, index) => <li key={index}>{item}</li>)}</ul>
        </section>}
        {planState.scope.clarification && <p>补充 · {planState.scope.clarification}</p>}
        <ul aria-label="候选卡片">{planState.scope.cards.map(card => <li key={card.id}>{card.title} · {card.projectName || '无归属项目'}</li>)}</ul>
        <ul aria-label="候选成员">{planState.scope.members.map(member => <li key={member.id}>{member.name} · {member.roleLabel || '未设置岗位'} · {member.projectName || '全局'}</li>)}</ul>
      </details>
      {button('授权并请 CEO 拟方案', () => operate(requestPlan), !canRequest)}
    </section>}
    {planState?.status === 'working' && <>
      <p role="status">CEO 正在拟定方案。你可以稍后回来查看。</p>
      {button('核对方案进度', () => operate(async () => {
        if (typeof adapter.refreshHandoff === 'function') await readWithDeadline(() => adapter.refreshHandoff(planState.handoffId));
        await check();
      }))}
    </>}
    {planState?.status === 'unconfirmed' && <>
      <p role="status">本次拟案状态待核实。你可以核对原请求或手动安排。</p>
      {button('核对原请求', () => operate(async () => {
        if (typeof adapter.refreshHandoff === 'function') await readWithDeadline(() => adapter.refreshHandoff(planState.handoffId));
        await check();
      }))}
    </>}
    {retryable && <>
      {planState.status === 'clarification' ? <section aria-label="需求澄清结果">
        <p>{planState.proposal.reason}</p>
        <p>原始目标 · {target.goal}</p>
        <h4>相关术语</h4>
        <dl>{planState.proposal.terms.map(item => <React.Fragment key={item.term}>
          <dt>{item.term}</dt><dd>{item.meaning} · {item.whenToUse}</dd>
        </React.Fragment>)}</dl>
        <h4>成熟做法</h4>
        <ul>{planState.proposal.approaches.map(item => <li key={item.name}><b>{item.name}</b> · {item.description}（取舍：{item.tradeoff}）</li>)}</ul>
        <h4>建议</h4>
        <p>{planState.proposal.recommendation.approach} · {planState.proposal.recommendation.why}</p>
        <h4>可能遗漏</h4><ul>{planState.proposal.omissions.map(item => <li key={item}>{item}</li>)}</ul>
        {planState.proposal.uncertainties.length > 0 && <><h4>仍待核实</h4>
          <ul>{planState.proposal.uncertainties.map(item => <li key={item.question}>{item.question} · {item.basis}</li>)}</ul></>}
        <h4>来源依据</h4>
        {planState.proposal.sources.length > 0 ? <ul>{planState.proposal.sources.map(item =>
          <li key={item.url}>{item.title} · {item.publisher} · {item.url} · 支持：{item.supports}</li>)}</ul>
          : <p>未附可核验来源；仍需确认的事项已列在待核实中。</p>}
        <h4>建议改写</h4>
        <p>{planState.proposal.rewrite.goal}</p>
        <p>交付物：{planState.proposal.rewrite.deliverables.join('；')}</p>
        <p>完成标准：{planState.proposal.rewrite.acceptance.join('；')}</p>
        <p>限制：{planState.proposal.rewrite.constraints.join('；') || '未增加限制'}</p>
      </section> : planState.status === 'question' ? <>
        {decision && <section aria-label="需董事长决定">
          <h4>需董事长决定 · {CEO_DECISION_LABELS[decision.category]}</h4>
          <p>CEO 建议 · {decision.recommendation}</p>
          <p>影响 · {decision.impact}</p>
        </section>}
        <p>{planState.proposal.reason}</p>
        <label>{planState.proposal.question}<textarea maxLength={500} value={clarification} disabled={blocked}
          onChange={event => setClarification(event.target.value)} /></label>
      </> : <p role="status">{planState.status === 'stale' ? '任务归属已变化，请重新拟案或手动安排。'
        : planState.status === 'invalid' ? 'CEO 未返回可核对的方案。' : '本次拟案未完成。'}</p>}
      {planState.status === 'clarification'
        ? button('确认改写并继续拟案', () => operate(() => prepare(true, planState.proposalDigest)))
        : button(decision ? '记录答复并核对拟案范围' : '重新核对拟案范围', () => operate(() => prepare(true)), planState.status === 'question' && !clarification.trim())}
    </>}
    {draft && <>
      <p>{draft.reason}</p>
      {template && <details>
        <summary>{template.title}流程模板</summary>
        <ol>{template.steps.map(step => <li key={step.title}>{step.title} · {step.recommendedRole}</li>)}</ol>
        {button('用模板替换步骤', () => edit({ steps: template.steps.map(({ title, acceptance }) => ({ title, acceptance, executionKind: 'local_text' })) }))}
      </details>}
      <div className="form-grid">
        <label>业务归属<select value={draft.kind} disabled={blocked} onChange={event => edit({
          kind: event.target.value, cardId: planState.scope.cards[0]?.id ?? '', title: '', projectName: '', ownerId: null,
        })}>
          <option value="existing" disabled={!planState.scope.cards.length}>关联已有卡片</option><option value="new">新建卡片</option>
        </select></label>
        {draft.kind === 'existing' ? <label>业务卡片<select value={draft.cardId || ''} disabled={blocked}
          onChange={event => edit({ cardId: event.target.value, ownerId: null })}>
          <option value="">选择业务卡片</option>{planState.scope.cards.map(card => <option key={card.id} value={card.id}>{card.title}</option>)}
        </select></label> : <>
          <label>新卡片标题<input value={draft.title ?? ''} maxLength={120} disabled={blocked} onChange={event => edit({ title: event.target.value })} /></label>
          <label>项目名称<input value={draft.projectName ?? ''} maxLength={120} disabled={blocked} onChange={event => edit({ projectName: event.target.value })} /></label>
        </>}
        {chosen?.responsibleAgentId ? <p>卡片负责人 · {owner?.name ?? '当前负责人不可用'}（沿用）</p>
          : staffedOwnerId && owner?.id === staffedOwnerId ? <p>CEO 已安排负责人 · {owner.name}</p>
          : <label>负责人<select value={owner?.id || ''} disabled={blocked}
            onChange={event => edit({ ownerId: event.target.value || null })}>
            <option value="">选择负责人</option>{owners.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select></label>}
      </div>
      {draft.steps.map((step, index) => <fieldset key={index}><legend>{index === 0 ? '第一步 · 确认后待启动' : `步骤 ${index + 1}`}</legend>
        <label>任务标题<input value={step.title} maxLength={200} disabled={blocked} onChange={event => editStep(index, { title: event.target.value })} /></label>
        <label>验收标准<textarea value={step.acceptance} maxLength={1000} disabled={blocked} onChange={event => editStep(index, { acceptance: event.target.value })} /></label>
        <details open={step.executionKind === 'file_write' || undefined}><summary>文件与执行要求</summary>
          <label>执行方式<select value={step.executionKind} disabled={blocked} onChange={event => editStep(index, {
            executionKind: event.target.value, ...(event.target.value === 'local_text' && { requiredFiles: [] }),
          })}><option value="local_text">文字交付</option><option value="file_write">文件交付</option></select></label>
          {step.executionKind === 'file_write' && <label>必交文件（每行一个相对路径）<textarea value={(step.requiredFiles ?? []).join('\n')}
            disabled={blocked} onChange={event => editStep(index, { requiredFiles: event.target.value.split('\n') })} /></label>}
        </details>
        {draft.steps.length > 1 && <button className="button" type="button" disabled={blocked}
          aria-label={`移除步骤 ${index + 1}`} onClick={() => edit({ steps: draft.steps.filter((_, ordinal) => ordinal !== index) })}>移除步骤</button>}
      </fieldset>)}
      {draft.steps.length < GOAL_WORKFLOW_MAX_STEPS && <button className="button" type="button" disabled={blocked}
        onClick={() => edit({ steps: [...draft.steps, { title: '', acceptance: '', executionKind: 'local_text' }] })}>添加后续步骤</button>}
      {!owner && <p>缺少可用负责人{draft.missingRole ? ` · 建议岗位 ${draft.missingRole}` : ''}。</p>}
      {!owner && !chosen?.responsibleAgentId && typeof onStaffing === 'function' && button('查看补岗建议',
        () => onStaffing({ projectName, missingRole: draft.missingRole, firstStep: draft.steps[0],
          plannedProject: draft.kind === 'new' || sameStaffingScope ? { targetId, handoffId: planState.handoffId, proposalDigest: planState.proposalDigest, projectName } : null }))}
      {!owner && chosen?.responsibleAgentId && <p>请在手动安排中处理卡片负责人，或改选业务归属。</p>}
      {owner && <p>{draft.kind === 'new' ? '新建卡片' : '关联卡片'} · {chosen?.title ?? draft.title}　执行人 · {owner.name}。第一步派发后待你授权和启动。</p>}
      {owner && !validPlan && <p>请补齐卡片和步骤。文件交付需要填写必交文件，标题与验收标准需符合长度限制。</p>}
      {owner && button('确认方案并派发第一步', apply, !validPlan)}
    </>}
    {planState?.status === 'applied' && <>
      <p role="status">方案已确认，第一步已派发。</p>
      {button('查看第一步任务', event => {
        const trigger = event.currentTarget;
        return operate(() => onApplied(planState.receipt, trigger));
      })}
    </>}
    {working && <p role="status">正在处理，请稍候…</p>}
  </section>;
}

function message(cause) {
  const code = cause?.message ?? '';
  if (code === 'ceo-plan-card-changed' || code === 'ceo-plan-stale' || code === 'ceo-plan-card-owner-changed') return '方案或卡片已变化，请刷新核对，或手动安排。';
  if (code === 'ceo-plan-authorization-changed') return '已有授权与本次范围不同，请核对此任务的授权记录。';
  if (/route|model|模型|ceo/i.test(code) && /unavailable|unsupported|未就绪|不可用/i.test(code)) return '拟案条件尚未就绪，请核对 CEO 的 DSH 模型，或手动安排。';
  if (cause?.name === 'TimeoutError') return '本次操作还没有确认。可重试核对，原目标仍保留。';
  return code || '操作暂未确认，可刷新核对或手动安排。';
}
