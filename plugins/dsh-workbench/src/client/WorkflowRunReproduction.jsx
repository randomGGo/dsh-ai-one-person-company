import React from 'react';
import { compareWorkflowRunScopes, WORKFLOW_RUN_FIELDS, WORKFLOW_RUN_TARGETS, workflowRunReproductionValid } from '../shared/workflow-run-reproduction.mjs';

export function workflowRunReproductionFromDraft(check) {
  return check.runReproduction === undefined ? check.runEvidence?.reproduction : check.runReproduction;
}

export function WorkflowRunReproductionDraft({ value, disabled, onChange }) {
  return <div>
    <label><input type="checkbox" checked={Boolean(value)} disabled={disabled}
      onChange={(event) => onChange(event.target.checked ? {} : null)} />登记复跑信息</label>
    {value && <>
      <label>验证类型<select disabled={disabled} value={value.target ?? ''} onChange={(event) => onChange({ ...value, target: event.target.value })}>
        <option value="">选择实际验证类型</option>
        {Object.entries(WORKFLOW_RUN_TARGETS).map(([target, label]) => <option key={target} value={target}>{label}</option>)}
      </select></label>
      {Object.entries(WORKFLOW_RUN_FIELDS).map(([key, { label, limit }]) => <label key={key}>{label}{key === 'discoveredScope' ? '（可留空）' : ''}
        {key === 'sourceCommit'
          ? <input disabled={disabled} maxLength={limit} value={value[key] ?? ''} placeholder="40 位 Git 提交号"
            onChange={(event) => onChange({ ...value, [key]: event.target.value })} />
          : <textarea disabled={disabled} rows={2} maxLength={limit} value={value[key] ?? ''}
            onChange={(event) => onChange({ ...value, [key]: event.target.value })} />}
      </label>)}
      <small>检查范围每行填一个文件或测试组，两处用相同写法。取不到实际范围可留空。命令和配置请去掉凭据。</small>
      {!workflowRunReproductionValid(value) && <small>请填齐验证类型、源码提交、运行器、配置、复跑方法和计划范围。</small>}
    </>}
  </div>;
}

export function WorkflowRunReproduction({ value }) {
  if (!value) return null;
  const difference = compareWorkflowRunScopes(value);
  const mismatched = difference && (difference.missing.length > 0 || difference.extra.length > 0);
  const label = !difference ? '实际范围待核对' : mismatched ? '登记的计划与实际范围有差异' : '已登记的范围一致';
  return <details>
    <summary>检查交接 · {WORKFLOW_RUN_TARGETS[value.target]} · {label}</summary>
    {Object.entries(WORKFLOW_RUN_FIELDS).map(([key, { label }]) => <p key={key} style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
      <b>{label}</b>{'\n'}{value[key] || '未登记'}
    </p>)}
    {mismatched && <ul>
      {difference.missing.map((item) => <li key={'missing:' + item}>原定范围内，实际未登记 · <code>{item}</code></li>)}
      {difference.extra.map((item) => <li key={'extra:' + item}>实际范围中新增 · <code>{item}</code></li>)}
    </ul>}
  </details>;
}

export function WorkflowLocalTestEvidence({ report, reproduction }) {
  if (!report) return <p>当前文件与登记指纹一致，未识别到可核对的本地检查报告结构。</p>;
  const { source } = report;
  const sourceStatus = source.commit && source.finishedCommit && source.commit !== source.finishedCommit
    ? '检查开始与结束时的提交不同。'
    : source.dirty || source.finishedDirty ? '检查开始或结束时有未提交改动，单凭提交号无法确认受测内容。'
      : source.commit && source.finishedCommit && source.dirty === false && source.finishedDirty === false
        ? '检查开始和结束均记录为同一提交，工作区状态均为干净。'
        : '报告缺少完整的开始及结束版本凭证。';
  const statuses = { passed: '通过', failed: '失败', interrupted: '中断', unavailable: '未取得结果' };
  return <details open>
    <summary>本地检查报告 · 离线 · {report.exitCode === 0 ? '记录退出成功' : '记录退出失败'}</summary>
    {report.environment && <p>环境 · {report.environment}</p>}
    <p>开始提交 {source.commit ? <code>{source.commit}</code> : '未登记'} · 结束提交 {source.finishedCommit ? <code>{source.finishedCommit}</code> : '未登记'}</p>
    <p>{sourceStatus}</p>
    {reproduction && reproduction.target !== 'offline' &&
      <p role="status">验收项登记的场景为{WORKFLOW_RUN_TARGETS[reproduction.target]}，关联报告记录的是离线检查。</p>}
    {reproduction?.sourceCommit && source.commit && reproduction.sourceCommit !== source.commit &&
      <p role="status">验收项登记的源码提交与报告开始提交不同。</p>}
    {report.replay?.command ? <details>
      <summary>{report.replay.fileFiltersFromVitest ? '按 Vitest 选中的文件复跑' : '按已记录的启动参数复跑'}</summary>
      <p>在对应源码的隔离仓库根目录设置 <code>DSH_APP_ASAR</code> 并执行以下命令。
        {report.replay.mode === 'full' && <>全量还需核对 <code>B03_MXC_STAGE_PACKAGE</code> 对应的包。</>}
        {' '}设置 <code>DSH_WORKBENCH_TEST_EVIDENCE=1</code> 可保存复跑报告。</p>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{report.replay.command}</pre>
    </details> : report.replay?.otherArgumentCount > 0
      ? <p>有 {report.replay.otherArgumentCount} 个参数未记录，精确复跑请核对原命令或操作记录。</p> : null}
    {report.groups.map((group, index) => <section key={index} aria-label={group.name}>
      <p><b>{group.name}</b> · {statuses[group.status]}{group.runner && ` · ${group.runner}`}{group.runnerVersion && ` ${group.runnerVersion}`}</p>
      {group.configuration && <p>配置 <code>{group.configuration}</code>{group.configurationDigest && <> · 配置指纹 <code>{group.configurationDigest}</code></>}</p>}
      {group.zodFixtureVersion && <p>RC5 测试用 Zod {group.zodFixtureVersion}</p>}
      {group.scope ? <WorkflowLocalTestScope scope={group.scope} reproduction={reproduction} /> : <p>{group.scopeStatus === 'explicit-invocation-only'
        ? '报告仅记录调用入口，实际发现的检查范围待核对。' : '报告未提供可核对的发现范围。'}</p>}
    </section>)}
    <p>范围和结果来自本地报告。报告文件已核对登记指纹，运行来源仍需独立核验。</p>
  </details>;
}

function WorkflowLocalTestScope({ scope, reproduction }) {
  const exact = scope.selectedFiles.length > 0 && scope.missing.length === 0 && scope.extra.length === 0
    && scope.unnamedSelectedCount === 0 && scope.unnamedDiscoveredCount === 0;
  const declared = reproduction?.discoveredScope?.trim();
  const registered = declared && compareWorkflowRunScopes({ selectedScope: declared, discoveredScope: scope.discoveredFiles.join('\n') });
  return <>
    <p>配置选中 {scope.selectedFiles.length} 项 · 实际发现 {scope.discoveredFiles.length} 项 · {exact ? '报告内两者一致' : '范围待核对'}</p>
    {(scope.unnamedSelectedCount > 0 || scope.unnamedDiscoveredCount > 0) && <p>不能定位的选中项 {scope.unnamedSelectedCount} 个 · 不能定位的发现项 {scope.unnamedDiscoveredCount} 个</p>}
    {scope.unhandledErrorCount > 0 && <p>检查过程有 {scope.unhandledErrorCount} 个未处理错误。</p>}
    {scope.resultFileCount > 0 ? <p>已取得 {scope.resultFileCount} 个文件的逐例统计 · 通过 {scope.results.passed} · 失败 {scope.results.failed}
      {' · '}跳过 {scope.results.skipped} · 待定 {scope.results.pending} · 未知 {scope.results.unknown}</p>
      : <p>报告缺少可核对的逐例统计。</p>}
    {scope.issueFiles?.length > 0 && <details><summary>查看失败、跳过及待核对文件</summary>
      <ul>{scope.issueFiles.map(({ file, failedModule, counts }) => <li key={file}>
        <code>{file}</code>{failedModule && ' · 文件检查失败'} · 失败 {counts.failed} · 跳过 {counts.skipped} · 待定 {counts.pending} · 未知 {counts.unknown}
      </li>)}</ul>
    </details>}
    {registered && (registered.extra.length > 0 || registered.missing.length > 0) &&
      <p>手工登记的发现范围与本报告的 Vitest 文件清单不同。若登记使用测试组或子集，请核对对应文件。</p>}
    <details>
      <summary>查看测试范围</summary>
      {scope.missing.map(file => <p key={`missing:${file}`}>原定但未发现 · <code>{file}</code></p>)}
      {scope.extra.map(file => <p key={`extra:${file}`}>额外发现 · <code>{file}</code></p>)}
      {scope.discoveredFiles.length > 0 && <ul>{scope.discoveredFiles.map(file => <li key={file}><code>{file}</code></li>)}</ul>}
    </details>
  </>;
}
