import React, { useState } from 'react';
import { DOUYIN_AUDIENCE_METRICS, DOUYIN_WORK_METRICS } from '../shared/douyin-observation.mjs';

export function DouyinObservationImport({ busy, binding, onImport }) {
  const [works, setWorks] = useState([]);
  const [nextKey, setNextKey] = useState(1);
  const sampleBinding = binding?.readerScope === 'sample-import';
  const allowSample = !binding || sampleBinding;

  return <details className="team-workflow-details">
    <summary>手工导入或演练</summary>
    {allowSample && <>
      <p className="note">演练样例会留在此卡片，可练习编辑和下载交接单。实际记录请使用另一张卡片。</p>
      <button className="button" type="button" disabled={busy} onClick={() => onImport('sample')}>载入演练样例</button>
    </>}
    {!sampleBinding && <form onSubmit={async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = new FormData(form);
      const metrics = (fields, prefix) => Object.fromEntries(Object.keys(fields).map((key) => [key, values.get(`${prefix}-${key}`)]));
      const result = await onImport('manual', {
        sourceLabel: values.get('sourceLabel'),
        observedAt: `${values.get('observedAt')}:00+08:00`,
        audiencePeriod: `${values.get('periodStart')} 至 ${values.get('periodEnd')}`,
        audience: metrics(DOUYIN_AUDIENCE_METRICS, 'audience'),
        works: works.map((key) => ({
          workId: values.get(`work-${key}-id`),
          title: values.get(`work-${key}-title`),
          releaseDate: values.get(`work-${key}-date`),
          metrics: metrics(DOUYIN_WORK_METRICS, `work-${key}`),
        })),
      });
      if (result) {
        form.reset();
        setWorks([]);
      }
    }}>
      <fieldset disabled={busy}>
        <legend>手工录入观察快照</legend>
        <p className="note">填写你有权使用的公开作品及指标。空白表示缺少数据。作品指标按观察时点的累计数录入，百分比用 0 到 100。</p>
        {!binding && <p className="note">该卡片尚无在线账号，导入后会建立本机观察记录。</p>}
        <label>来源说明<input name="sourceLabel" required maxLength={120} placeholder="例如：11 月 10 日创作者后台导出表" /></label>
        <label>观察时间（北京时间）<input name="observedAt" type="datetime-local" required /></label>
        <label>粉丝统计起始日<input name="periodStart" type="date" required /></label>
        <label>粉丝统计截止日（首尾共 7 天）<input name="periodEnd" type="date" required /></label>
        <details><summary>账号指标</summary><MetricInputs fields={DOUYIN_AUDIENCE_METRICS} prefix="audience" /></details>
        {works.map((key, index) => <fieldset key={key}>
          <legend>作品 {index + 1}</legend>
          <label>作品标题<input name={`work-${key}-title`} maxLength={300} required /></label>
          <label>作品 ID（可选）<input name={`work-${key}-id`} maxLength={120} /></label>
          <label>发布日期<input name={`work-${key}-date`} type="date" required /></label>
          <details><summary>作品指标</summary><MetricInputs fields={DOUYIN_WORK_METRICS} prefix={`work-${key}`} /></details>
          <button className="button" type="button" onClick={() => setWorks((old) => old.filter((item) => item !== key))}>移除作品 {index + 1}</button>
        </fieldset>)}
        <div className="button-row">
          <button className="button" type="button" disabled={works.length >= 20} onClick={() => { setWorks((old) => [...old, nextKey]); setNextKey(nextKey + 1); }}>添加作品</button>
          <button className="button button-primary" type="submit">保存到所选业务卡</button>
        </div>
      </fieldset>
    </form>}
  </details>;
}

function MetricInputs({ fields, prefix }) {
  return Object.entries(fields).map(([key, label]) => {
    const percent = key === 'completionRate' || key === 'twoSecondBounceRate';
    return <label key={key}>{label}{percent ? '（%）' : ''}
      <input name={`${prefix}-${key}`} type="number" min={key === 'netFollowerChange' ? undefined : 0}
        max={percent ? 100 : undefined} step={percent ? 'any' : 1} />
    </label>;
  });
}
