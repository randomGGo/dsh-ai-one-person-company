import React from 'react';

const sources = { unknown: '来源未登记', manual: '手工整理', sample: '工作台样例', reference: '外部参考' };
const fields = [
  ['sourceUrl', '来源网址', 2048], ['version', '参考版本', 160], ['fingerprint', '来源内容指纹', 64],
  ['license', '许可证声明', 512], ['applicability', '适用场景和岗位', 600], ['requirements', '所需能力或材料', 600],
];

export function skillCatalogDraft(skill = {}) {
  const { updatedAt, ...catalog } = skill.catalog ?? {};
  return { kind: 'skill', id: skill.id ?? null, name: skill.name ?? '', description: skill.description ?? '',
    isTemplate: skill.isTemplate === true, catalog: { status: 'active', sourceKind: skill.id ? 'unknown' : 'manual', ...catalog } };
}

export function matchesSkillCatalog(skill, query, filter) {
  const status = skill.catalog?.status ?? 'active';
  if (filter && filter !== status) return false;
  const matchText = [skill.name, skill.description, sources[skill.catalog?.sourceKind ?? 'unknown'],
    ...fields.map(([key]) => skill.catalog?.[key])].filter(Boolean).join('\n').toLocaleLowerCase();
  return matchText.includes(query.trim().toLocaleLowerCase());
}

export function SkillCatalogSummary({ skill }) {
  const catalog = skill.catalog;
  return <small>{catalog?.status === 'disabled' ? '已停用' : '可选'} · {sources[catalog?.sourceKind ?? 'unknown']}
    {catalog?.version && ` · ${catalog.version}`}{catalog?.applicability && ` · ${catalog.applicability}`}</small>;
}

export function SkillCatalogDetails({ skill }) {
  return <details><summary>来源与适用说明</summary>
    <p>{skill.description || '未填写工作说明'}</p>
    <dl>{fields.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{skill.catalog?.[key] || '未登记'}</dd></div>)}</dl>
  </details>;
}

export function SkillCatalogEditor({ value, disabled, onChange }) {
  return <>
    <label>目录状态<select value={value.status} disabled={disabled} onChange={(event) => onChange({ ...value, status: event.target.value })}>
      <option value="active">可选</option><option value="disabled">停用</option>
    </select></label>
    {value.status === 'disabled' && <small>停用后，新交办、模板和 Agent 的新增关联将跳过此技能。已有交办保留冻结的说明。依赖原技能配置的继续执行可能需要重新核对。</small>}
    <label>来源<select value={value.sourceKind} disabled={disabled} onChange={(event) => onChange({ ...value, sourceKind: event.target.value })}>
      {Object.entries(sources).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>
    {fields.map(([key, label, limit]) => <label key={key}>{label}
      <input type={key === 'sourceUrl' ? 'url' : 'text'} maxLength={limit} disabled={disabled} value={value[key] ?? ''}
        onChange={(event) => onChange({ ...value, [key]: event.target.value })} />
    </label>)}
    <small>所需能力是使用说明。实际项目文件和工具权限在任务授权中核对。</small>
  </>;
}
