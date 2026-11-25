import React, { useRef, useState } from 'react';
import { readWithDeadline } from './workspace-read.mjs';

const messages = {
  'workspace-binding-owner-required': '只能由工作台用户绑定工作区。',
  'workspace-binding-scope-invalid': '请逐行填写仓库内相对文件或目录，不使用通配符、绝对路径或上级路径。',
  'workspace-binding-scope-duplicate': '修改范围中有重复路径，请合并后检查。',
  'workspace-binding-verification-failed': '目录、分支或提交已变化，请重新检查后绑定。',
  'workspace-binding-revision-conflict': '绑定已被其他操作更新，请重新载入。',
  'workspace-binding-preview-unavailable': '目录无法核验，请使用已有分支和提交的 Git 仓库根目录。',
  'workspace-binding-configured-filter-not-supported': '此仓库配置了 Git clean/process 过滤器，当前暂不支持检查；原配置和文件保持不变。',
};
const loadLabel = '读取已保存绑定';
const readbackLabel = '核对绑定结果';

function matchesSavedBinding(binding, input) {
  return binding?.revision === (input.expectedRevision ?? 0) + 1
    && ['handoffId', 'workspaceRoot', 'repositoryId', 'branch', 'baseCommit', 'currentCommit']
      .every(field => binding[field] === input[field])
    && Array.isArray(binding.declaredScope) && binding.declaredScope.length === input.declaredScope.length
    && input.declaredScope.every((path, index) => path === binding.declaredScope[index]);
}

export function TaskWorkspaceBindingPanel({ adapter, handoffId, handoffs = [], onBindingChanged = () => {}, onViewHandoff, formatDate }) {
  const [opened, setOpened] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [operationLabel, setOperationLabel] = useState('');
  const busy = Boolean(operationLabel);
  const [root, setRoot] = useState('');
  const [scope, setScope] = useState('');
  const [inspection, setInspection] = useState(null);
  const [candidate, setCandidate] = useState(null);
  const [error, setError] = useState(null);
  const [needsBindingReadback, setNeedsBindingReadback] = useState(false);
  const [bindingFeedback, setBindingFeedback] = useState('');
  const locked = busy || needsBindingReadback;
  const pending = useRef(false);
  const summaryRef = useRef(null);
  const checkScopeRef = useRef(null);
  const available = ['getTaskWorkspaceBinding', 'inspectTaskWorkspaceBinding', 'previewTaskWorkspaceBinding', 'bindTaskWorkspace']
    .every((method) => typeof adapter?.[method] === 'function');

  const act = async (label, operation) => {
    if (pending.current) return;
    pending.current = true; setOperationLabel(label);
    if (error?.label !== label) setError(null);
    try { await operation(); setError(null); }
    catch (reason) {
      setError({ label, message: reason?.name === 'TimeoutError' ? `${label}超时。请先核对当前状态，再重试。`
        : messages[reason?.message] ?? `${label}失败。请重试。` });
    }
    finally { pending.current = false; setOperationLabel(''); }
  };
  const binding = inspection?.binding;
  const load = (retryControl) => act(loadLabel, async () => {
    setBindingFeedback('');
    const editing = loaded && (root !== (binding?.workspaceRoot ?? '') || scope !== (binding?.declaredScope ?? []).join('\n'));
    const saved = await readWithDeadline(() => adapter.getTaskWorkspaceBinding(handoffId));
    if (!editing) {
      setRoot(saved?.workspaceRoot ?? ''); setScope((saved?.declaredScope ?? []).join('\n'));
    }
    setInspection(saved ? { status: 'unchecked', binding: saved, conflicts: [] } : null);
    setCandidate(null); setLoaded(true);
    if (loaded && binding?.revision !== saved?.revision) {
      setBindingFeedback('工作区登记已变化，请重新核验成果文件。');
      onBindingChanged();
    }
    if (retryControl && retryControl.ownerDocument.activeElement === retryControl) summaryRef.current?.focus();
  });
  const check = () => act('检查目录与范围', async () => {
    setCandidate(null); setBindingFeedback('');
    const result = await readWithDeadline(() => adapter.previewTaskWorkspaceBinding({ handoffId, workspaceRoot: root.trim(),
      declaredScope: scope.split(/\r?\n/).map((value) => value.trim()).filter(Boolean) }));
    if (result?.status !== 'ready' || !result.input) throw new Error('workspace-binding-preview-unavailable');
    setCandidate(result);
  });
  const applyBinding = (result, message, trigger) => {
    setInspection(result); setCandidate(null);
    setRoot(result.binding.workspaceRoot); setScope(result.binding.declaredScope.join('\n'));
    setNeedsBindingReadback(false); setBindingFeedback(message);
    if (trigger && trigger === trigger.ownerDocument.activeElement) summaryRef.current?.focus();
    onBindingChanged();
  };
  const confirmBinding = (trigger) => act('关联工作区', async () => {
    if (!candidate || needsBindingReadback) return;
    setBindingFeedback('');
    let result;
    let revisionConflict = false;
    try { result = await readWithDeadline(() => adapter.bindTaskWorkspace(candidate.input)); }
    catch (reason) {
      if (reason?.message === 'workspace-binding-verification-failed') {
        setInspection(binding ? { status: 'unchecked', binding, conflicts: [] } : null);
        setCandidate(null);
        if (trigger && trigger === trigger.ownerDocument.activeElement) checkScopeRef.current?.focus();
        onBindingChanged();
        throw reason;
      }
      revisionConflict = reason?.message === 'workspace-binding-revision-conflict';
      if (!revisionConflict && reason?.name !== 'TimeoutError') throw reason;
    }
    if (matchesSavedBinding(result?.binding, candidate.input)) {
      applyBinding(result, '工作区绑定已保存。', trigger);
    } else {
      setInspection(binding ? { status: 'unchecked', binding, conflicts: [] } : null);
      setNeedsBindingReadback(true);
      setBindingFeedback(revisionConflict
        ? '当前登记版本已变化。已保留目录和范围，请核对当前登记。'
        : '暂未确认绑定结果。已保留目录和范围，请先核对当前登记。');
      onBindingChanged();
    }
  });
  const verifyBinding = (trigger) => act(readbackLabel, async () => {
    if (!candidate || !needsBindingReadback) return;
    const saved = await readWithDeadline(() => adapter.getTaskWorkspaceBinding(handoffId));
    if (saved !== null && (saved?.handoffId !== handoffId || !Number.isSafeInteger(saved.revision))) {
      throw new Error('workspace-binding-readback-invalid');
    }
    const readback = saved ? { status: 'unchecked', binding: saved, conflicts: [] } : null;
    if (matchesSavedBinding(saved, candidate.input)) {
      applyBinding(readback, '已核对，当前登记与本次确认一致。', trigger);
    } else {
      setInspection(readback); setCandidate(null); setNeedsBindingReadback(false);
      setBindingFeedback('未找到与本次确认一致的绑定。原输入已保留，请重新检查目录与范围。');
      if (trigger && trigger === trigger.ownerDocument.activeElement) checkScopeRef.current?.focus();
      onBindingChanged();
    }
  });
  const change = (update) => { update(); setCandidate(null); setError(null); setBindingFeedback(''); };
  const inspectLabel = '核对当前工作区';
  const inspectionFeedback = binding && (operationLabel === inspectLabel || error?.label === inspectLabel);
  const loadFeedback = operationLabel === loadLabel || error?.label === loadLabel;
  const feedback = busy ? <p role="status">正在{operationLabel}…</p> : error ? <p role="alert">{error.message}</p> : null;
  const currentTask = handoffs.find((item) => item.id === handoffId);

  return <details className="task-workspace-binding" onToggle={(event) => {
    setOpened(event.currentTarget.open);
    if (event.currentTarget.open && available && !loaded && !pending.current) void load();
  }}>
    <summary ref={summaryRef}>代码工作区与修改范围</summary>
    {opened && (!available ? <p>当前宿主不支持工作区绑定，请在更新后的 DSH 中使用。</p>
      : !loaded ? <>
        {error?.label === loadLabel ? <>
          {feedback}
          <button className="button" type="button" aria-disabled={busy}
            onClick={event => void load(event.currentTarget)}>重试读取工作区登记</button>
        </> : <p role="status">正在读取已保存的工作区登记…</p>}
      </> : <>
        <p>仅代码任务需要绑定已有的独立 Git 工作区。这里记录目录、分支和修改范围，保留原文件，不创建或切换分支，也不授予 Agent 文件或终端权限。</p>
        {binding && <div className="task-workspace-facts">
          <p>{needsBindingReadback ? '上次读取的目录' : '当前目录'}：<code>{binding.workspaceRoot}</code></p>
          <p>分支：<code>{binding.branch}</code> · 基线 {binding.baseCommit.slice(0, 8)} · 登记提交 {binding.currentCommit.slice(0, 8)} · 绑定版本 {binding.revision}</p>
          <p>本任务修改范围 · {binding.declaredScope.join('、')}</p>
          <p>{inspection.status === 'verified' ? '目录与提交身份已核验' : inspection.status === 'changed' ? '目录、分支或提交已变化，请重新检查并确认绑定' : inspection.status === 'unavailable' ? '当前工作区无法核验' : '已载入登记信息，本次尚未核验'}</p>
          {inspection.reason && messages[inspection.reason] && <p role="status">{messages[inspection.reason]}</p>}
          {inspection.workspaceState?.clean === false && <p>工作树有未提交修改；提交记录未覆盖这些内容。</p>}
          {inspection.workspaceState?.submodulesExcluded && <p>Git 子模块内容未检查；需要查看时请将子模块单独绑定为任务工作区。</p>}
          <WorkspaceConflicts conflicts={inspection.conflicts} handoffs={handoffs} onViewHandoff={onViewHandoff} />
          {inspection.coordinationIncomplete && <p>部分改动路径或子模块未能核对，请补查后再安排并行。</p>}
          {inspection.status === 'verified' && !inspection.coordinationIncomplete && !inspection.conflicts?.length && <p>已登记的同仓库任务中，未发现交叉路径或共用目录。</p>}
          <button className="button" type="button" aria-disabled={locked} onClick={() => {
            if (!locked) void act(inspectLabel, async () => {
              setBindingFeedback('');
              setInspection({ status: 'unchecked', binding, conflicts: [] });
              const observed = await readWithDeadline(() => adapter.inspectTaskWorkspaceBinding(handoffId));
              setInspection(observed);
              if (observed.status === 'changed' || observed.binding?.revision !== binding.revision) {
                setCandidate(null);
                onBindingChanged();
              }
            });
          }}>{inspectLabel}</button>
          {inspectionFeedback && feedback}
        </div>}
        {!binding && !candidate && <p>此任务尚未关联代码工作区。</p>}
        <div className="task-workspace-form">
          <label>已有代码目录<input value={root} maxLength={2000} disabled={locked}
            placeholder="填写此任务独立 Git 工作区的完整路径" onChange={(event) => change(() => setRoot(event.target.value))} /></label>
          <label>计划修改的文件或目录（每行一项）<textarea value={scope} rows={3} maxLength={50000} disabled={locked}
            placeholder={'src/features\ntests/features.test.mjs'} onChange={(event) => change(() => setScope(event.target.value))} /></label>
          <div className="button-row">
            <button ref={checkScopeRef} className={candidate ? 'button' : 'button button-primary'} type="button"
              disabled={!root.trim() || !scope.trim()} aria-disabled={locked}
              onClick={() => { if (!locked) void check(); }}>检查目录与范围</button>
            <button className="button" type="button" aria-disabled={locked}
              onClick={() => { if (!locked) void load(); }}>重新载入已保存绑定</button>
          </div>
          {loadFeedback && feedback}
          {candidate && <div className="task-workspace-facts">
            <p>待确认：<code>{candidate.input.workspaceRoot}</code> · 分支 <code>{candidate.input.branch}</code> · 基线 {candidate.input.baseCommit.slice(0, 8)} · 当前提交 {candidate.input.currentCommit.slice(0, 8)}</p>
            <p>修改范围：{candidate.input.declaredScope.join('、')}</p>
            {candidate.workspaceState?.clean === false && <p>此目录已有未提交修改；成果中可能包含原有 WIP，不能据此认定由本任务产生。</p>}
            <WorkspaceConflicts conflicts={candidate.conflicts} handoffs={handoffs} onViewHandoff={onViewHandoff} />
            {candidate.coordinationIncomplete && <p>部分改动路径或子模块未能核对，请补查后再安排并行。</p>}
            <button className="button button-primary" type="button" aria-disabled={busy} onClick={event => {
              if (!busy) void (needsBindingReadback ? verifyBinding(event.currentTarget) : confirmBinding(event.currentTarget));
            }}>{needsBindingReadback ? readbackLabel : '确认关联此任务'}</button>
          </div>}
          {!inspectionFeedback && !loadFeedback && feedback}
          {!busy && !error && bindingFeedback && <p role="status">{bindingFeedback}</p>}
        </div>
        {currentTask && <TaskRunOverlap key={handoffId} currentTask={currentTask} handoffs={handoffs} formatDate={formatDate} />}
      </>)}
  </details>;
}

function WorkspaceConflicts({ conflicts = [], handoffs, onViewHandoff }) {
  if (!conflicts.length) return null;
  return <div className="task-workspace-facts" aria-label="修改范围需要协调">
    <b>修改范围需要协调</b>
    <ul>{conflicts.map(conflict => {
      const task = handoffs.find(item => item.id === conflict.handoffId);
      return <li key={conflict.handoffId}>
        <p><b>{task?.goal ?? conflict.handoffId}</b>{task?.snapshot?.agent?.name && ` · 负责人 ${task.snapshot.agent.name}`}</p>
        {conflict.sameRoot && <p>两项任务共用一个工作目录。</p>}
        {conflict.status === 'changed' && <p>另一任务的目录、分支或提交与登记有变化，请重新核对。</p>}
        {conflict.status === 'unavailable' && <p>另一工作区当前无法核验，以下为已登记范围。</p>}
        {conflict.scopePairs?.length ? <ul>{conflict.scopePairs.map(({ own, peer }) => <li key={JSON.stringify([own, peer])}>
          本任务 <code>{own}</code> · 另一任务 <code>{peer}</code>
        </li>)}</ul> : conflict.overlappingPaths?.length > 0 && <p>{conflict.overlappingPaths.join('、')}</p>}
        {conflict.truncated && <p>仅显示前 100 组重叠范围，请核对两个任务的完整声明。</p>}
        {conflict.observedPaths?.length > 0 && <>
          <p>Git 观察到以下交叉路径，可能包含既有改动，请确认修改归属。</p>
          <ul>{conflict.observedPaths.map(({ workspace, path }) => <li key={JSON.stringify([workspace, path])}>
            {workspace === 'own' ? '本任务工作区' : '相关任务工作区'} <code>{path}</code>
          </li>)}</ul>
          {conflict.observedPathsTruncated && <p>仅显示前 100 条观察到的路径。</p>}
        </>}
        {task && onViewHandoff && <button className="button" type="button" onClick={(event) => onViewHandoff(task, event.currentTarget)}>打开相关任务</button>}
      </li>;
    })}</ul>
    <p>先确认各自负责的路径。共用文件或目录时，安排串行处理，或重新分配工作区与修改范围。</p>
  </div>;
}

function runWindow(task) {
  const execution = task?.execution;
  const telemetry = execution?.telemetry;
  if (!['completed', 'failed', 'cancelled'].includes(execution?.status) || !execution.requestId || !execution.sessionId
    || telemetry?.requestId !== execution.requestId || telemetry?.sessionId !== execution.sessionId) return null;
  const start = Date.parse(telemetry.requestStartedAt);
  const end = Date.parse(execution.completedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end, sessionId: execution.sessionId, requestId: execution.requestId } : null;
}

function TaskRunOverlap({ currentTask, handoffs, formatDate = value => value }) {
  const [opened, setOpened] = useState(false);
  const [peerId, setPeerId] = useState('');
  const project = currentTask.snapshot?.card?.projectName;
  const isPeer = task => task.id !== currentTask.id
    && (project ? task.snapshot?.card?.projectName === project : task.cardId === currentTask.cardId);
  const peers = opened ? handoffs.filter(isPeer) : [];
  if (opened ? peers.length === 0 : !handoffs.some(isPeer)) return null;
  const peer = peers.find(task => task.id === peerId);
  const current = peer ? runWindow(currentTask) : null;
  const other = runWindow(peer);
  const independent = current && other && current.sessionId !== other.sessionId && current.requestId !== other.requestId;
  const overlapMs = independent ? Math.max(0, Math.min(current.end, other.end) - Math.max(current.start, other.start)) : null;
  const asTime = ms => { const iso = new Date(ms).toISOString(); return <time dateTime={iso} title={iso}>{formatDate(iso)}</time>; };
  return <details className="task-workspace-facts" open={opened} onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>对照两项任务的请求时间</summary>
    {opened && <>
      <label>同项目任务<select value={peerId} onChange={event => setPeerId(event.target.value)}>
        <option value="">选择要对照的任务</option>
        {peers.map(task => <option key={task.id} value={task.id}>{task.goal}</option>)}
      </select></label>
      {peer && <div role="status">
        {current && <p>本任务 · {asTime(current.start)} → {asTime(current.end)}</p>}
        {other && <p>对照任务 · {asTime(other.start)} → {asTime(other.end)}</p>}
        <p>{overlapMs !== null ? overlapMs > 0 ? `Host 任务观察区间重叠 ${overlapMs / 1000} 秒。` : '两项任务的 Host 观察区间没有重叠。'
          : current && other ? '两项记录未对应独立的会话及请求。' : '缺少请求开始或终态时间，任务观察区间待核对。'}</p>
      </div>}
      <small>区间从 Host 记录的任务请求开始，到 Host 读回终态为止。区间可能包含模型排队和结果读回等待。模型流时间见各任务的「耗时与 token」回执。</small>
    </>}
  </details>;
}
