import React, { useEffect, useMemo, useRef, useState } from 'react';
import { advancePersonalArchive, buildPersonalArchiveFiles, parsePersonalArchiveDraft, personalArchiveFieldLimit,
  personalArchivePasteLimit, personalArchivePrompt, personalArchiveQuestions } from '../shared/personal-archive.mjs';
import './archive-personal-intake.css';

const blank = () => Object.fromEntries(personalArchiveQuestions.map(({ key }) => [key, '']));
const reviewLabels = {
  background: '个人背景', preference: '协作偏好', goal: '任务目标', status: '当前进展和下一步',
  bounds: '规则与边界', project: '所属项目',
};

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
  const files = useMemo(() => buildPersonalArchiveFiles(draft ?? answers), [draft, answers]);
  const question = personalArchiveQuestions[step];
  const heading = useRef(null);
  const promptCopy = useRef(null);
  const closeButton = useRef(null);
  const closeChoice = useRef(null);
  const saving = useRef(false);
  const reviewing = draft !== null;

  useEffect(() => { heading.current?.focus(); }, [mode, reviewing]);
  useEffect(() => { if (closing) closeChoice.current?.focus(); }, [closing]);

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(personalArchivePrompt);
      setCopyStatus('提示词已复制。');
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
    const next = parsePersonalArchiveDraft(paste);
    if (!next) {
      setError(`没有找到可用草稿。请复制 AI 生成的完整草稿（六项，每项最多 ${personalArchiveFieldLimit} 字）。`);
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

  const confirm = async () => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await adapter.createPersonalArchive(draft);
      if (result?.created !== true) throw new Error('archive-personal-create-unconfirmed');
      onSaved?.(result);
    } catch (cause) {
      setError(cause?.message === 'archive-personal-existing-binding'
        ? '检测到已有或不可读取的档案绑定，已停止创建。请先从工作台打开当前档案。'
        : cause?.message === 'archive-personal-destination-exists'
          ? '默认位置已存在档案，出于保护未覆盖任何内容。请通过原有导入入口选择并核验该档案。'
        : '创建失败，档案未确认完成。请检查默认文档位置后重试。');
    } finally { saving.current = false; setBusy(false); }
  };

  return <section className="archive-personal-intake wb-ui-surface" aria-labelledby="personal-intake-title">
    <header>
      <div><h2 id="personal-intake-title">创建个人协作档案</h2>
        <p>整理一份以后可以交给 AI 接手的档案。请勿填写密码、验证码、密钥或证件号码。</p></div>
      <button className="button" type="button" disabled={busy || closing} ref={closeButton}
        onClick={() => paste.trim() || Object.values(draft ?? answers).some(value => value.trim()) ? setClosing(true) : onClose()}>关闭</button>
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
      <p>把提示词发到你选用的 AI 对话，聊完请它生成草稿。把草稿粘到下方，确认前可修改。</p>
      <div className="button-row">
        <button className="button" type="button" onClick={copyPrompt}>复制建档提示词</button>
        {copyStatus && <span role="status">{copyStatus}</span>}
      </div>
      <details className="personal-intake-prompt-preview">
        <summary>查看提示词</summary>
        <textarea ref={promptCopy} value={personalArchivePrompt} readOnly rows={8} aria-label="建档提示词" />
      </details>
      <label>粘贴 AI 生成的草稿<textarea rows={5} value={paste} maxLength={personalArchivePasteLimit}
        placeholder="粘贴 AI 给出的整段草稿" onChange={(event) => { setPaste(event.target.value); setError(''); }} /></label>
      <div className="personal-intake-actions">
        <button className="button" type="button" onClick={() => { setError(''); setMode('guided'); }}>改为逐项填写</button>
        <button className="button button-primary" type="submit" disabled={!paste.trim()}>核对草稿</button>
      </div>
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
      <div className="personal-intake-review-fields">
        {personalArchiveQuestions.map(({ key }) => <label key={key}>{reviewLabels[key]}<textarea maxLength={personalArchiveFieldLimit} rows={2} disabled={busy}
          value={draft[key]} onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} /></label>)}
      </div>
      <details className="personal-intake-files">
        <summary>预览将创建的文件（{Object.keys(files).length} 项）</summary>
        {Object.entries(files).map(([name, contents]) => <details className="personal-intake-file" key={name}>
          <summary>{name}</summary><pre>{contents}</pre>
        </details>)}
      </details>
      <div className="personal-intake-actions">
        <button className="button" type="button" disabled={busy} onClick={() => {
          if (mode === 'prompt') setPaste(JSON.stringify(draft, null, 2));
          else { setAnswers(draft); setStep(0); }
          setError('');
          setDraft(null);
        }}>{mode === 'prompt' ? '返回粘贴草稿' : '返回问答'}</button>
        <button className="button button-primary" type="button" disabled={busy} onClick={confirm}>{busy ? '正在创建…' : '确认新建并绑定'}</button>
      </div>
    </div>}
    {!closing && error && <p className="notice notice-error personal-intake-error" role="alert">{error}</p>}
  </section>;
}
