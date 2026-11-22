import React, { useEffect, useState } from 'react';
import { DOUYIN_AUDIENCE_METRICS, DOUYIN_WORK_METRICS, douyinDraftSources, douyinSourceKind } from '../shared/douyin-observation.mjs';

const QUALITY_LABELS = {
  insufficient_baseline: '只有单次观察，趋势与原因尚不可判断',
  baseline_missing: '缺少可比基线',
  not_aligned: '发布后观察时长未对齐，不可比较',
  comparable: '发布后观察时长已对齐（误差不超过 1 小时）',
};

export function DouyinHandoffEvidence({ adapter, handoffId }) {
  const [state, setState] = useState({ status: 'loading', evidence: null, error: '' });

  useEffect(() => {
    let current = true;
    setState({ status: 'loading', evidence: null, error: '' });
    adapter.getDouyinHandoffEvidence(handoffId).then((evidence) => {
      if (evidence && (evidence.handoffId !== handoffId || evidence.draft?.linkedHandoffId !== handoffId)) {
        throw new Error('读取的草稿证据与当前交办不匹配。');
      }
      if (current) setState({ status: evidence ? 'loaded' : 'empty', evidence, error: '' });
    }).catch((reason) => {
      if (current) setState({ status: 'failed', evidence: null, error: reason instanceof Error ? reason.message : String(reason) });
    });
    return () => { current = false; };
  }, [adapter, handoffId]);

  const draft = state.evidence?.draft;
  const sources = douyinDraftSources(draft?.evidence);
  if (state.status === 'empty') return null;
  return <details className="team-workflow-details douyin-handoff-evidence">
    <summary>抖音观察证据与验收依据</summary>
    {state.status === 'loading' && <p role="status">正在读取此交办关联的抖音证据…</p>}
    {state.status === 'failed' && <p role="alert">抖音证据读取失败：{state.error}</p>}
    {state.status === 'loaded' && draft && <>
      <p style={{ overflowWrap: 'anywhere' }}><b>关联草稿 SHA-256：</b>{/^[a-f0-9]{64}$/u.test(draft.editVersion ?? '')
        ? <code>{draft.editVersion}</code> : '未提供版本指纹'}</p>
      <p><b>证据状态：</b>{draft.evidence.comparisonReason === 'missing_shared_metric' ? '缺少共同作品指标，当前不可比较' : QUALITY_LABELS[draft.evidenceQuality] ?? draft.evidenceQuality}</p>
      <p><b>观察来源：</b>账号 {draft.evidence.accountIdentity || '未知'} · {draft.kind === 'douyin_video_trial_review'
        ? `基线快照 ${draft.evidence.baselineSnapshotId || '缺失'} · 试验快照 ${draft.evidence.trialSnapshotId} · 试验作品 ${draft.evidence.trialWorkId || `${draft.evidence.trialTitle} / ${draft.evidence.trialReleaseDate}`}`
        : `快照 ${draft.evidence.snapshotId} · 作品 ${draft.evidence.workId || `${draft.evidence.title} / ${draft.evidence.releaseDate}`}`}</p>
      <p><b>观察时间与范围：</b>{formatDate(draft.evidence.observedAt ?? draft.evidence.trialObservedAt)} · 账号统计周期 {draft.evidence.audiencePeriod ?? draft.evidence.trialAudiencePeriod ?? '未确认'} · {sources.length ? '作品范围仅含该次录入的条目。' : '作品范围仅为当时已加载页面中确认公开发布的作品。'}</p>
      {sources.map(([label, source]) => <p key={label}>{label} {douyinSourceKind(source)} · {source.label} · 录入于 {formatDate(source.importedAt)}</p>)}
      {draft.evidence.trialPublishedAt && <p><b>试验作品发布时间：</b>{formatShanghaiDate(draft.evidence.trialPublishedAt)}（用户确认的 UTC+8 时间，不代表平台验证精度）；发布后观察 {draft.evidence.trialHoursSincePublish} 小时。</p>}
      <h4>{sources.length ? '快照所载指标' : '观察事实'}</h4>
      {draft.facts?.length ? <ul>{draft.facts.map((fact, index) => <li key={`${fact.sourceSnapshotId}-${fact.side ?? ''}-${fact.metric}-${index}`}>
        {scopeLabel(fact)} · {metricLabel(fact)}：{fact.value}{fact.period ? ` · ${fact.period}` : ''}{fact.hoursSincePublish != null ? ` · 发布后 ${fact.hoursSincePublish} 小时` : ''} · 来源快照 {fact.sourceSnapshotId}
      </li>)}</ul> : <p>来源快照没有可展示的已确认指标。</p>}
      <h4>待验证假设</h4><ul>{draft.hypotheses?.map((item, index) => <li key={index}>{item}</li>)}</ul>
      <p><b>交付物：</b>{draft.deliverable}</p>
      {draft.script && <><h4>试做脚本</h4><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{draft.script}</p></>}
      <h4>验收标准</h4><ul>{draft.acceptance?.map((item, index) => <li key={index}>{item}</li>)}</ul>
      {draft.roleGuidance && <div className="note">
        <p><b>项目负责人：</b>{draft.roleGuidance.projectLead}</p>
        <p><b>升级 CEO 决策：</b>{draft.roleGuidance.escalateToCeoWhen}</p>
      </div>}
      <p className="note">此处仅展示交办创建时保存的只读证据，不会重新读取账号、调用模型或授权自动发布。</p>
    </>}
  </details>;
}

function scopeLabel(fact) {
  const scope = fact.scope ?? (fact.period ? 'account_7_day' : 'video');
  const base = scope === 'account_7_day' ? '账号近 7 天' : '作品级';
  return fact.side ? `${base} ${fact.side === 'baseline' ? '基线' : '试验'}` : base;
}

function formatDate(value) {
  if (!value) return '未知';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '未知' : date.toLocaleString();
}

function formatShanghaiDate(value) {
  if (!value) return '未知';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '未知' : new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(date);
}

function metricLabel(fact) {
  const metrics = (fact.scope ?? (fact.period ? 'account_7_day' : 'video')) === 'account_7_day' ? DOUYIN_AUDIENCE_METRICS : DOUYIN_WORK_METRICS;
  return metrics[fact.metric] ?? fact.metric;
}
