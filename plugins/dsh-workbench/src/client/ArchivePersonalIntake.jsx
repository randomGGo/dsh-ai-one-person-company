import React, { useEffect, useMemo, useRef, useState } from 'react';
import { advancePersonalArchive, buildPersonalArchiveFiles, isProjectArchiveDraft, normalizePersonalArchiveInput, personalArchiveEntryIssues,
  parsePersonalArchiveDraft, personalArchiveFieldLimit, personalArchivePasteLimit, personalArchivePrompt,
  personalArchiveQuestions } from '../shared/personal-archive.mjs';
import { personalArchiveProjectDetails, personalArchiveTaskDetails } from '../shared/personal-archive-projects.mjs';
import { readWithDeadline } from './workspace-read.mjs';
import './archive-personal-intake.css';

const blank = () => Object.fromEntries(personalArchiveQuestions.map(({ key }) => [key, '']));
const reviewLabels = {
  background: '个人背景', preference: '协作偏好', goal: '任务目标', status: '当前进展和下一步',
  bounds: '规则与边界', project: '所属项目',
};
const fileSections = { '00-入口': '入口与索引', '01-个人档案': '个人档案', '02-任务档案': '任务档案',
  '03-通用规则': '通用规则', '04-项目档案': '项目档案' };
const projectNameIssues = { missing: '填写项目名称。', duplicate: '项目名称重复，请改成不同的名称。' };

function ArchiveFilePreviews({ files, grouped }) {
  const rows = Object.entries(files);
  const preview = ([name, contents]) => <details className="personal-intake-file" key={name}>
    <summary>{name}</summary><pre>{contents}</pre>
  </details>;
  return <details className="personal-intake-files">
    <summary>预览将创建的文件（{rows.length} 项）</summary>
    {grouped ? Object.entries(fileSections).map(([folder, label]) => {
      const section = rows.filter(([name]) => name.startsWith(`${folder}/`));
      return section.length > 0 && <details key={folder} className="personal-intake-group">
        <summary>{label}（{section.length} 项）</summary>{section.map(preview)}
      </details>;
    }) : rows.map(preview)}
  </details>;
}

export function ArchivePersonalIntake({ adapter, onClose, onSaved }) {
  const [answers, setAnswers] = useState(blank);
  const [draft, setDraft] = useState(null);
  const [step, setStep] = useState(0);
  const [mode, setMode] = useState('prompt');
  const [paste, setPaste] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pendingRequest, setPendingRequest] = useState(null);
  const normalizedDraft = useMemo(() => draft && normalizePersonalArchiveInput(draft), [draft]);
  const files = useMemo(() => normalizedDraft && buildPersonalArchiveFiles(normalizedDraft), [normalizedDraft]);
  const projectDraft = isProjectArchiveDraft(draft);
  const question = personalArchiveQuestions[step];
  const heading = useRef(null);
  const promptCopy = useRef(null);
  const pasteInput = useRef(null);
  const closeButton = useRef(null);
  const closeChoice = useRef(null);
  const checkSaveButton = useRef(null);
  const createButton = useRef(null);
  const saving = useRef(false);
  const reviewing = draft !== null;
  const hasPastedDraft = Boolean(paste.trim());

  useEffect(() => { heading.current?.focus(); }, [mode, reviewing]);
  useEffect(() => { if (closing) closeChoice.current?.focus(); }, [closing]);
  useEffect(() => { if (pendingRequest) checkSaveButton.current?.focus(); }, [pendingRequest]);

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(personalArchivePrompt);
      setCopyStatus('已复制，发到你选用的 AI 会话即可开始。');
    } catch {
      const field = promptCopy.current;
      if (!field) return;
      field.closest('details').open = true;
      field.select();
      field.focus();
      setCopyStatus('可手动复制已选中的提示词。');
    }
  };

  const previewDraft = (event) => {
    event.preventDefault();
    const next = parsePersonalArchiveDraft(paste, { forReview: true });
    if (!next) {
      setError('无法打开草稿。回到刚才的 AI 会话，发送「请按建档提示词的格式重发草稿，只输出一个 JSON 对象。」然后粘贴完整回复。');
      pasteInput.current?.focus();
      return;
    }
    setError('');
    setDraft(next);
  };

  const answerAndContinue = (value) => {
    const next = advancePersonalArchive(answers, step, value);
    setAnswers(next.answers);
    setError('');
    if (next.draft) setDraft(next.draft);
    else setStep(next.step);
  };

  const finishSave = (result, requestId) => {
    const hasProjects = projectDraft ? normalizedDraft.projects.length > 0 : Boolean(normalizedDraft.project);
    onSaved?.(result, hasProjects, requestId);
  };

  const confirm = async () => {
    if (saving.current || pendingRequest || !normalizedDraft) return;
    saving.current = true;
    setBusy(true);
    setError('');
    const requestId = typeof adapter.getPersonalArchiveCreateReceipt === 'function' ? globalThis.crypto.randomUUID() : undefined;
    try {
      const result = await readWithDeadline(() => adapter.createPersonalArchive(normalizedDraft, requestId));
      if (result?.created !== true) throw new Error('archive-personal-create-unconfirmed');
      finishSave(result, requestId);
    } catch (cause) {
      if (cause?.message === 'archive-personal-existing-binding') {
        setError('检测到已有或不可读取的档案绑定，请从工作台打开当前档案。');
      } else if (cause?.message === 'archive-personal-destination-exists') {
        setError('默认位置已存在档案。请打开「导入已有档案」选择并核对。');
      } else if (requestId) {
        setPendingRequest(requestId);
        setError('未收到建档结果。请先核对保存结果，草稿已保留。');
      } else {
        setError('档案未确认完成。请检查默认文档位置后重试。');
      }
    } finally { saving.current = false; setBusy(false); }
  };

  const checkSave = async () => {
    if (saving.current || !pendingRequest) return;
    saving.current = true;
    setBusy(true);
    try {
      const result = await readWithDeadline(() => adapter.getPersonalArchiveCreateReceipt(pendingRequest));
      if (result?.status === 'saved' && result.created === true && result.bindingId) finishSave(result, pendingRequest);
      else if (result?.status === 'unbound') {
        setPendingRequest(null);
        setError('当前尚未绑定档案。可以重新确认新建，草稿已保留。');
        requestAnimationFrame(() => createButton.current?.focus());
      } else {
        setError(result?.status === 'pending' ? '建档仍在进行，请稍后再核对。'
          : '当前已有绑定档案。请从交办台打开档案核对，草稿仍在此处。');
      }
    } catch {
      setError('暂时无法核对保存结果。草稿已保留，可以在这里重新核对。');
    } finally { saving.current = false; setBusy(false); }
  };

  return <section className="archive-personal-intake wb-ui-surface" aria-labelledby="personal-intake-title">
    <header>
      <div><h2 id="personal-intake-title">创建个人协作档案</h2>
        <p>整理一份以后可以交给 AI 接手的档案。请勿填写密码、验证码、密钥或证件号码。</p></div>
      <button className="button" type="button" disabled={busy || closing} ref={closeButton}
        onClick={() => paste.trim() || Object.values(draft ?? answers).some(value => typeof value === 'string' && value.trim()) ? setClosing(true) : onClose()}>关闭</button>
    </header>
    {closing ? <div className="personal-intake-close-choice" role="group" aria-label="关闭并放弃建档草稿">
      <p>关闭后会清除本次未保存的建档草稿。</p>
      <div className="button-row">
        <button className="button button-primary" type="button" ref={closeChoice} onClick={() => {
          setClosing(false);
          requestAnimationFrame(() => closeButton.current?.focus());
        }}>继续编辑</button>
        <button className="button" type="button" onClick={onClose}>放弃草稿</button>
      </div>
    </div> : !draft && mode === 'prompt' ? <form className="personal-intake-prompt" onSubmit={previewDraft}>
      <h3 ref={heading} tabIndex={-1}>通过 AI 对话整理</h3>
      <p>把提示词发到你选用的 AI 会话。聊完后，在会话里说「生成草稿」，再把完整回复粘贴回来。</p>
      <div className="button-row">
        <button className={hasPastedDraft ? 'button' : 'button button-primary'} type="button" onClick={copyPrompt}>复制建档提示词</button>
        {copyStatus && <span role="status">{copyStatus}</span>}
      </div>
      <details className="personal-intake-prompt-preview">
        <summary>查看提示词</summary>
        <textarea ref={promptCopy} value={personalArchivePrompt} readOnly rows={8} aria-label="建档提示词" />
      </details>
      <label>粘贴 AI 生成的草稿<textarea ref={pasteInput} rows={5} value={paste} maxLength={personalArchivePasteLimit}
        aria-invalid={error ? true : undefined} aria-describedby={error ? 'personal-intake-draft-error' : undefined}
        placeholder="粘贴 AI 给出的整段草稿" onChange={(event) => { setPaste(event.target.value); setError(''); }} /></label>
      {error && <p id="personal-intake-draft-error" className="notice notice-error personal-intake-error" role="alert">{error}</p>}
      <div className="personal-intake-actions">
        <button className={hasPastedDraft ? 'button button-primary' : 'button'} type="submit" disabled={!hasPastedDraft}>核对草稿</button>
      </div>
      <details className="personal-intake-prompt-preview">
        <summary>其他建档方式</summary>
        <button className="text-link" type="button" onClick={() => { setError(''); setMode('guided'); }}>改为逐项填写</button>
      </details>
    </form> : !draft ? <div className="personal-intake-question">
      <h3 ref={heading} tabIndex={-1}>逐项填写</h3>
      <p className="personal-intake-progress">问题 {step + 1} / {personalArchiveQuestions.length}</p>
      <label htmlFor="personal-intake-answer">{question.label}<small>{question.hint}</small></label>
      <textarea id="personal-intake-answer" rows={4} maxLength={personalArchiveFieldLimit} value={answers[question.key]} onChange={(event) => setAnswers((current) => ({ ...current, [question.key]: event.target.value }))} />
      <div className="personal-intake-actions">
        <button className="button" type="button" onClick={() => setMode('prompt')}>改用 AI 对话</button>
        <button className="button" type="button" onClick={() => answerAndContinue('')}>跳过</button>
        <button className="button button-primary" type="button" onClick={() => answerAndContinue(answers[question.key])}>{step + 1 === personalArchiveQuestions.length ? '核对档案' : '下一问'}</button>
      </div>
    </div> : <div className="personal-intake-review">
      <h3 ref={heading} tabIndex={-1}>核对并修改内容</h3>
      <p>确认后，插件会在本机创建并绑定个人档案。可留空缺少依据的内容。</p>
      {!files && <p className="notice notice-error" role="alert">请处理项目或任务中的提示，再确认建档。</p>}
      <div className="personal-intake-review-fields">
        {personalArchiveQuestions.filter(({ key }) => Object.hasOwn(draft, key)).map(({ key }) => <label key={key}>{reviewLabels[key]}
          <textarea maxLength={personalArchiveFieldLimit} rows={2} disabled={busy || Boolean(pendingRequest)} value={draft[key]}
            onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} /></label>)}
      </div>
      {projectDraft && <ProjectArchiveReview draft={draft} onChange={setDraft} busy={busy || Boolean(pendingRequest)} />}
      {files && <ArchiveFilePreviews files={files} grouped={projectDraft} />}
      <div className="personal-intake-actions">
        <button className="button" type="button" disabled={busy || Boolean(pendingRequest)} onClick={() => {
          if (mode === 'prompt') setPaste(JSON.stringify(draft, null, 2));
          else { setAnswers(draft); setStep(0); }
          setError('');
          setDraft(null);
        }}>{mode === 'prompt' ? '返回粘贴草稿' : '返回问答'}</button>
        {pendingRequest
          ? <button className="button button-primary" type="button" ref={checkSaveButton} aria-disabled={busy} onClick={checkSave}>{busy ? '正在核对…' : '核对保存结果'}</button>
          : <button className="button button-primary" type="button" ref={createButton} disabled={busy || !normalizedDraft} onClick={confirm}>{busy ? '正在创建…' : '确认新建并绑定'}</button>}
      </div>
    </div>}
    {!closing && error && reviewing && <p className="notice notice-error personal-intake-error" role="alert">{error}</p>}
  </section>;
}

function ProjectArchiveReview({ draft, onChange, busy }) {
  const issues = personalArchiveEntryIssues(draft);
  const detailFields = [['status', '当前进展'], ['nextStep', '下一步'], ['decisions', '已确认决定'], ['evidence', '已发生的操作与证据']];
  const groups = [
    { key: 'projects', label: '项目', fields: [['scope', '目标与范围'], ...detailFields], extraLabel: '验收、技术与发布',
      extraFields: Object.entries(personalArchiveProjectDetails).map(([key, detail]) => [key, detail.label]) },
    { key: 'tasks', label: '任务', fields: [['goal', '任务目标'], ...detailFields], extraLabel: '验收、资料与待确认',
      extraFields: Object.entries(personalArchiveTaskDetails) },
  ];
  const update = (group, index, key, value) => onChange(current => ({ ...current,
    [group]: current[group].map((item, position) => position === index ? { ...item, [key]: value } : item),
  }));

  return groups.filter(({ key }) => draft[key].length).map(({ key, label, fields, extraLabel, extraFields }) => {
    const tasks = key === 'tasks';
    const needsReview = tasks ? issues.tasks.some(issue => issue.missingName || issue.invalidProject) : issues.projects.some(Boolean);
    return <details key={key} className="personal-intake-group">
      <summary>{label}（{draft[key].length}）{needsReview && <small> · 待核对</small>}</summary>
      {draft[key].map((item, index) => {
        const invalidProject = tasks && issues.tasks[index].invalidProject;
        const nameIssue = tasks ? issues.tasks[index].missingName && '填写任务名称。' : projectNameIssues[issues.projects[index]];
        const project = tasks ? draft.projects[(item.projectIndex ?? 0) - 1] : undefined;
        const projectName = invalidProject ? '项目归属待修正'
          : project ? project.name.trim() || '未命名项目' : '独立或归属待确认';
        const editField = ([field, caption]) => <label key={field}>{caption}
          <textarea rows={2} value={item[field] ?? ''} maxLength={personalArchiveFieldLimit} disabled={busy}
            onChange={event => update(key, index, field, event.target.value)} /></label>;
        return <details className="personal-intake-file" key={index}>
          <summary>{item.name.trim() || `未命名${label}`}{tasks && ` · ${projectName}`}
            {nameIssue && <small> · 名称待修正</small>}</summary>
          <div className="personal-intake-review-fields personal-intake-item-fields">
            <label>{label}名称<input value={item.name} disabled={busy} maxLength={100} aria-invalid={Boolean(nameIssue) || undefined}
              onChange={event => update(key, index, 'name', event.target.value)} />{nameIssue && <small>{nameIssue}</small>}</label>
            {tasks && <label>所属项目<select value={item.projectIndex ?? ''} disabled={busy} aria-invalid={invalidProject || undefined}
              onChange={event => update(key, index, 'projectIndex', event.target.value ? Number(event.target.value) : null)}>
              {invalidProject && <option value={item.projectIndex} disabled>草稿中的项目编号无对应项目</option>}
              <option value="">独立或归属待确认</option>
              {draft.projects.map((value, position) => <option key={position} value={position + 1}>{value.name.trim() || '未命名项目'}</option>)}
            </select>{invalidProject && <small>请选择所属项目，或设为独立任务。</small>}</label>}
            {fields.map(editField)}
          </div>
          <details className="personal-intake-group">
            <summary>{extraLabel}{extraFields.some(([field]) => item[field]?.trim()) && <small> · 已填写</small>}</summary>
            <div className="personal-intake-review-fields personal-intake-item-fields">{extraFields.map(editField)}</div>
          </details>
        </details>;
      })}
    </details>;
  });
}
