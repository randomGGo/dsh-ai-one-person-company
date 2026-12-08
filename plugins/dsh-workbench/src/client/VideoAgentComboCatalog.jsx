import React, { useState } from 'react';

const roles = [
  ['director', '剪辑统筹'],
  ['footage', '素材整理'],
  ['editor', '视频剪辑'],
  ['contentReviewer', '内容审核'],
];

export function VideoAgentComboCatalog({ enabled, team = [], busy = false, onEnable }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  const members = new Map(team.map(member => [member.role, member]));
  const complete = roles.every(([role]) => members.get(role)?.status === 'enabled');
  return <article className="video-agent-combo" aria-label="视频剪辑组合 Agent">
    <h3>视频剪辑组合 Agent</h3>
    <p>剪辑统筹、素材整理、视频剪辑和内容审核协作处理同一项目任务。</p>
    <ul>{roles.map(([role, label]) => {
      const member = members.get(role);
      return <li key={role}>{label}：{member?.name ?? '未开通'} · {member?.status === 'enabled' ? '在岗' : member ? '待核对' : '缺少成员'}</li>;
    })}</ul>
    <button className="button" type="button" disabled={busy || working || (enabled && complete)} onClick={async () => {
      setWorking(true);
      setError(false);
      try { await onEnable?.(); }
      catch { setError(true); }
      finally { setWorking(false); }
    }}>{working ? '正在核对团队…' : enabled ? '重新核对并补齐团队' : '开通视频剪辑组合'}</button>
    {error && <p role="alert">未能更新视频团队，请重试。</p>}
  </article>;
}
