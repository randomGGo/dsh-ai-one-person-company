import React, { useMemo, useState } from 'react';
import { advancePersonalArchive, buildPersonalArchiveFiles, personalArchiveQuestions } from '../shared/personal-archive.mjs';
import './archive-personal-intake.css';

const blank = () => Object.fromEntries(personalArchiveQuestions.map(({ key }) => [key, '']));

export function ArchivePersonalIntake({ adapter, onClose, onSaved }) {
  const [answers, setAnswers] = useState(blank);
  const [draft, setDraft] = useState(null);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const files = useMemo(() => buildPersonalArchiveFiles(draft ?? answers), [draft, answers]);
  const question = personalArchiveQuestions[step];

  const answerAndContinue = (value) => {
    const next = advancePersonalArchive(answers, step, value);
    setAnswers(next.answers);
    setError('');
    if (next.draft) setDraft(next.draft);
    else setStep(next.step);
  };

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await adapter.createPersonalArchive(draft);
      onSaved?.(result);
    } catch (cause) {
      setError(cause?.message === 'archive-personal-existing-binding'
        ? '检测到已有或不可读取的档案绑定，已停止创建。请先从工作台打开当前档案。'
        : cause?.message === 'archive-personal-destination-exists'
          ? '默认位置已存在档案，出于保护未覆盖任何内容。请通过原有导入入口选择并核验该档案。'
        : '创建失败，档案未确认完成。请检查默认文档位置后重试。');
    } finally { setBusy(false); }
  };

  return <section className="archive-personal-intake" aria-labelledby="personal-intake-title">
    <header>
      <div><h2 id="personal-intake-title">创建个人协作档案</h2>
        <p>回答几项接续信息；不确定或暂时不想填写的内容可以跳过。每项最多 600 字。不要填写密码、验证码、API 密钥、证件号或银行卡号。</p></div>
      <button className="personal-intake-close" type="button" disabled={busy} onClick={onClose}>关闭</button>
    </header>
    {!draft ? <div className="personal-intake-question">
      <p className="personal-intake-progress">问题 {step + 1} / {personalArchiveQuestions.length}</p>
      <label htmlFor="personal-intake-answer">{question.label}<small>{question.hint}</small></label>
      <textarea id="personal-intake-answer" rows={4} maxLength={600} value={answers[question.key]} onChange={(event) => setAnswers((current) => ({ ...current, [question.key]: event.target.value }))} />
      <div className="personal-intake-actions">
        <button type="button" onClick={() => answerAndContinue('')}>跳过</button>
        <button type="button" onClick={() => answerAndContinue(answers[question.key])}>{step + 1 === personalArchiveQuestions.length ? '核对档案' : '下一问'}</button>
      </div>
    </div> : <div className="personal-intake-review">
      <h3>核对并修改内容</h3>
      <p>以下内容将分别写入个人档案、任务、项目入口和通用规则文件。</p>
      {personalArchiveQuestions.map(({ key, label }) => <label key={key}>{label}<textarea maxLength={600} rows={2} value={draft[key]} onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))} /></label>)}
      <h3>拟建文件预览</h3>
      {Object.entries(files).map(([name, contents]) => <details className="personal-intake-file" key={name}>
        <summary>{name}</summary><pre>{contents}</pre>
      </details>)}
      <div className="personal-intake-actions">
        <button type="button" disabled={busy} onClick={() => { setAnswers(draft); setStep(0); setDraft(null); }}>返回问答</button>
        <button type="button" disabled={busy} onClick={confirm}>{busy ? '正在创建…' : '确认新建并绑定'}</button>
      </div>
    </div>}
    {error && <p className="personal-intake-error" role="alert">{error}</p>}
  </section>;
}
