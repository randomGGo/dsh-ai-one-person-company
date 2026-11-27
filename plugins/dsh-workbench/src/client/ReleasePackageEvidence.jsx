import React, { useEffect, useRef, useState } from 'react';
import { readWithDeadline } from './workspace-read.mjs';

const BUILD_MESSAGES = {
  unavailable: '当前 Host 未提供可核对的构建清单。',
  'different-build': '磁盘构建与正在运行的 Host 不同。确认当前安装后再重启，随后复查。',
  'verification-failed': '构建文件未通过本机复查。请查看回退指引。',
  'legacy-record': '旧暂存记录缺少原始 ZIP 回执。已按现有构建清单核对文件。',
  'matches-staging-receipt': '本机文件与暂存回执一致。发行来源在安全启动前另行核对。',
  'verified-on-disk': '本机构建文件、清单摘要和运行中 Host 的构建时间一致。',
};

const SAFE_START_MESSAGES = {
  prepared: '上次更新已备份，换包状态尚待核对。',
  verifying: '上次更新正在等待启动验收。',
  'awaiting-shutdown': '上次更新尚待恢复。请正常退出 DSH，再打开安全启动入口。',
  accepted: '上次安全启动的 Host 和工作库核对通过。',
  'rolled-back': '上次安全启动已恢复旧插件文件，保留当时的工作库。',
};

const RECOVERY_BLOCK_MESSAGES = {
  'schema-changed': '工作库结构已变化，自动回退已停止。保留当前工作库和升级前备份，等待核对恢复包。',
  'database-check-failed': '工作库未通过启动检查，自动回退已停止。请先核对工作库和待处理任务。',
  'boot-configuration-changed': '启动配置已变化，自动回退已停止。请先核对 DSH 配置及定时任务状态，再从安全启动入口继续。',
  'plugin-layout-changed': '插件安装位置或入口已变化，自动回退已停止。请先核对 DSH 当前加载的插件位置。',
  'host-installation-changed': 'DSH 自身的安装文件已变化，自动回退已停止。请先核对 DSH 版本和安装位置。',
  'assets-unverified': '当前或备份中的插件文件未通过校验，自动回退已停止。请保留两份文件，核对其构建清单。',
};

const receiptDigest = (value) => /^[a-f0-9]{64}$/.test(value ?? '') ? value : null;

export function ReleasePackageEvidence({ adapter, staged }) {
  const [view, setView] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(null);
  const currentAdapter = useRef(adapter);
  currentAdapter.current = adapter;
  useEffect(() => {
    setView(null); setError(''); setBusy(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [adapter]);

  async function refresh() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () => request.current === controller && currentAdapter.current === adapter;
    setBusy(true); setError(''); setView(null);
    try {
      const result = await readWithDeadline(() => adapter.getReleasePackageEvidence(), controller);
      if (typeof result?.installed?.status !== 'string') throw new Error('release-evidence-invalid');
      if (isCurrent()) setView(result);
    } catch (cause) {
      if (isCurrent()) setError(cause?.name === 'TimeoutError'
        ? '读取构建清单超过 15 秒。可在原处重试。' : '无法读取构建清单。可在原处重试。');
    } finally {
      if (isCurrent()) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  const stagedReport = view?.staged;
  const lastSafeStart = view?.lastSafeStart;
  let versions = '';
  if (lastSafeStart?.previousVersion && lastSafeStart.nextVersion) {
    const { phase, previousVersion, nextVersion } = lastSafeStart;
    versions = phase === 'rolled-back' ? `尝试安装 ${nextVersion}，已恢复 ${previousVersion}。`
      : phase === 'accepted' ? `已从 ${previousVersion} 更新至 ${nextVersion}。`
      : `尝试从 ${previousVersion} 更新至 ${nextVersion}。`;
  }
  const sameStage = stagedReport && staged && stagedReport.version === staged.version
    && stagedReport.channel === staged.channel && stagedReport.receivedAt === (staged.receivedAt ?? null)
    && (stagedReport.receiptIdentity?.manifestSha256 ?? null) === receiptDigest(staged.receipt?.manifestSha256)
    && (stagedReport.receiptIdentity?.zipSha256 ?? null) === receiptDigest(staged.receipt?.zipSha256);
  const installedBuild = view?.installed.build;
  const stageDetails = sameStage && Boolean(stagedReport.zipSha256 || stagedReport.build);
  const stageNote = !stagedReport ? '尚未读到当前暂存包的校验结果。可重新核对文件。'
    : !sameStage ? '暂存记录有变化，请重新核对。'
    : BUILD_MESSAGES[stagedReport.status] ?? '校验清单状态待核对。';
  return <section className="release-package-evidence" aria-label="制品来源与校验">
    <div className="release-update-actions">
      <h4>制品来源与校验</h4>
      <button className="button" type="button" aria-disabled={busy || undefined} onClick={refresh}>{view ? '重新核对文件' : '核对构建清单'}</button>
    </div>
    <div className="release-package-summary release-live-message" role="status">{busy ? <p>正在读取构建清单…</p> : view && <>
      {lastSafeStart && <p>{RECOVERY_BLOCK_MESSAGES[lastSafeStart.recoveryBlock] ?? SAFE_START_MESSAGES[lastSafeStart.phase]} {versions}</p>}
      <p><b>当前 Host</b> · {BUILD_MESSAGES[view.installed.status] ?? '构建清单状态待核对。'}</p>
      {staged && <p><b>暂存包 {staged.version}</b> · {stageNote}</p>}
      {sameStage && lastSafeStart?.rolledBackStageArchiveDigest && lastSafeStart.rolledBackStageArchiveDigest === staged.archiveDigest
        && <p>此暂存包上次经安全启动回退，再次安全启动会跳过同一份包。</p>}
    </>}</div>
    {error && <p role="alert">{error}</p>}
    {(installedBuild || stageDetails) && <div className="release-guides">
      {installedBuild && <details>
        <summary>当前 Host 的构建清单</summary>
        <BuildEvidence build={installedBuild} />
      </details>}
      {stageDetails && <details>
        <summary>暂存包的校验清单</summary>
        {stagedReport.zipSha256 && <dl>
          <dt>标签与兼容要求</dt><dd>{stagedReport.tag} · DSH {stagedReport.dshCompatibility}</dd>
          <dt>导入时校验的 ZIP</dt><dd>{stagedReport.zipBytes.toLocaleString()} 字节 · <code>{stagedReport.zipSha256}</code></dd>
          <dt>可以复查的内容</dt><dd>{stagedReport.retainedArchive ? '暂存原始 ZIP、包内清单及文件' : '暂存清单及文件'}</dd>
        </dl>}
        {stagedReport.build && <BuildEvidence build={stagedReport.build} />}
      </details>}
    </div>}
  </section>;
}

function BuildEvidence({ build }) {
  return <>
    <dl>
      <dt>构建</dt><dd>{build.version} · {build.buildTime ?? '未记录构建时间'}</dd>
      <dt>源码提交</dt><dd><code>{build.commit ?? '未记录'}</code>{build.dirty === true ? ' · 含本机未提交改动' : ''}</dd>
      <dt>项目声明许可</dt><dd>{build.declaredLicense ?? '未记录'}</dd>
      <dt>构建清单 SHA-256</dt><dd><code>{build.provenanceSha256}</code></dd>
    </dl>
    <h4>运行文件 SHA-256</h4>
    <ul>{build.assets.map((asset) => <li key={asset.name}>{asset.name} · <code>{asset.sha256}</code></li>)}</ul>
    {build.bundled?.length > 0 && <><h4>随包依赖</h4><ul>{build.bundled.map((item, index) => <li key={`${item.name}:${index}`}>{item.name} {item.version}
      {item.source === 'dsh-app-asar' ? ' · DSH 安装包' : item.source === 'lockfile' ? ' · 构建锁定记录' : ''}</li>)}</ul></>}
    {build.hostPeers?.length > 0 && <><h4>宿主依赖要求</h4><ul>{build.hostPeers.map((item) => <li key={item.name}>{item.name} {item.range}{item.optional ? '（可选）' : ''}</li>)}</ul></>}
  </>;
}
