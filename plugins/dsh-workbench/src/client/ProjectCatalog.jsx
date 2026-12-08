import React, { useEffect, useRef, useState } from 'react';
import { CAPABILITY_VERSIONS, PROJECT_CAPABILITIES, PROJECT_PRESETS, latestCapabilityVersion } from '../shared/operations-workspace.mjs';

const handoffGoals = {
  video: '将已确认的口播素材制作成可播放 MP4。先核对素材、剪辑工具和权限，再交付成片供验收。',
  office: '按已确认的格式整理资料，交付可直接使用的文档或表格。',
  code: '完成范围明确的代码修改，交付可运行的改动和必要检查结果。',
};

export function useOperatingProjects(adapter) {
  const [profiles, setProfiles] = useState([]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (typeof adapter?.listOperatingProjects !== 'function') return;
    let live = true;
    adapter.listOperatingProjects().then(items => { if (live) setProfiles(items); }, () => {});
    return () => { live = false; };
  }, [adapter, revision]);
  return { profiles, refresh: () => setRevision(old => old + 1) };
}

export function ProjectChooser({ adapter, busy, onSaved }) {
  const [preset, setPreset] = useState('general');
  const [name, setName] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  const form = useRef(null);
  const attempt = useRef(null);
  if (typeof adapter?.createOperatingProject !== 'function') return null;
  const save = async event => {
    event.preventDefault();
    if (!name.trim() || working) return;
    const signature = JSON.stringify([name.trim(), preset]);
    if (attempt.current?.signature !== signature) attempt.current = { signature, requestId: crypto.randomUUID() };
    setError(false);
    setWorking(true);
    try {
      const saved = await adapter.createOperatingProject({ requestId: attempt.current.requestId, name, preset });
      attempt.current = null;
      setName('');
      setPreset('general');
      form.current.open = false;
      onSaved(saved);
    } catch {
      setError(true);
    } finally {
      setWorking(false);
    }
  };
  return <details ref={form} className="operations-project-picker">
    <summary>新建项目</summary>
    <form onSubmit={save}>
      <label>项目类型<select value={preset} disabled={working} onChange={event => setPreset(event.target.value)}>
        {Object.entries(PROJECT_PRESETS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}
      </select></label>
      <label>项目名称<input value={name} maxLength={80} required disabled={working} onChange={event => setName(event.target.value)} /></label>
      <button className="button button-primary" type="submit" disabled={busy || working || !name.trim()}>创建项目</button>
      {error && <p role="alert">创建结果待核对。可按原内容重试。</p>}
    </form>
  </details>;
}

export function ProjectCapabilityControls({ adapter, card, profile, builtinGitHub, busy, onChange, onHandoff }) {
  const [selected, setSelected] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  if (!card || typeof adapter?.addOperatingProjectCapability !== 'function') return null;
  const enabled = new Set(profile?.capabilities.map(item => item.capability));
  if (builtinGitHub) enabled.add('github');
  const options = Object.keys(PROJECT_CAPABILITIES).filter(id => !enabled.has(id));
  const team = profile?.videoTeam ?? [];
  const version = profile?.capabilities.find(item => item.capability === 'github')?.version ?? latestCapabilityVersion('github');
  const add = async event => {
    event.preventDefault();
    if (!selected || working) return;
    setError(false);
    setWorking(true);
    try {
      await adapter.addOperatingProjectCapability({ cardId: card.id, capability: selected });
      setSelected('');
      onChange();
    } catch {
      setError(true);
    } finally {
      setWorking(false);
    }
  };
  return <section className="operations-project-capabilities" aria-label="项目能力">
    {enabled.has('github') && typeof adapter.setOperatingCapabilityVersion === 'function' && <label>GitHub 模块版本
      <select value={version} disabled={working || busy} onChange={async event => {
        const next = Number(event.target.value);
        setWorking(true); setError(false);
        try {
          await adapter.setOperatingCapabilityVersion({ cardId: card.id, capability: 'github', version: next, expectedVersion: version });
          onChange();
        } catch {
          setError(true);
        } finally {
          setWorking(false);
        }
      }}>
        {Object.entries(CAPABILITY_VERSIONS.github).map(([id, label]) => <option key={id} value={id}>v{id} · {label}</option>)}
      </select>
    </label>}
    {enabled.has('video') && team.length > 0 && <details><summary>视频剪辑团队 · {team.length} 位</summary>
      <ul>{team.map(member => <li key={member.role}>{member.name} · {member.status === 'enabled' ? '在岗' : '待核对'}</li>)}</ul>
    </details>}
    {enabled.has('video') && team.length < 4 && <button className="button" type="button" disabled={busy || working}
      onClick={async () => {
        setWorking(true); setError(false);
        try { await adapter.addOperatingProjectCapability({ cardId: card.id, capability: 'video' }); onChange(); }
        catch { setError(true); }
        finally { setWorking(false); }
      }}>补齐视频团队</button>}
    {[...enabled].filter(id => handoffGoals[id]).map(id => <button className="button" key={id} type="button" disabled={busy}
      onClick={() => onHandoff?.(card, handoffGoals[id])}>交办{PROJECT_CAPABILITIES[id]}</button>)}
    {options.length > 0 && <details className="operations-project-picker">
      <summary>添加能力</summary>
      <form onSubmit={add}>
        <label>能力<select value={selected} disabled={working} onChange={event => setSelected(event.target.value)}>
          <option value="">选择能力</option>
          {options.map(id => <option key={id} value={id}>{PROJECT_CAPABILITIES[id]}</option>)}
        </select></label>
        <button className="button" type="submit" disabled={!selected || busy || working}>添加</button>
        {error && <p role="alert">暂时无法添加，可重试。</p>}
      </form>
    </details>}
    {error && !selected && <p role="alert">暂时无法保存能力设置，可重试。</p>}
  </section>;
}
