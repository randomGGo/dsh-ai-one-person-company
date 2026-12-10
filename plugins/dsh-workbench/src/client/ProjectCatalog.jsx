import React, { useEffect, useRef, useState } from 'react';
import { groupCardsByProject, operatingProjectCard } from './overview.mjs';
import { CAPABILITY_VERSIONS, PROJECT_CAPABILITIES, PROJECT_PRESETS, latestCapabilityVersion } from '../shared/operations-workspace.mjs';
import { VideoAgentComboCatalog } from './VideoAgentComboCatalog.jsx';

const handoffGoals = {
  video: '将已确认的口播素材制作成可播放 MP4。先核对素材、剪辑工具和权限，再交付成片供验收。',
  office: '按已确认的格式整理资料，交付可直接使用的文档或表格。',
  code: '完成范围明确的代码修改，交付可运行的改动和必要检查结果。',
};

const EMPTY_PROFILES = [];

export function useOperatingProjects(adapter) {
  const [profiles, setProfiles] = useState(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (typeof adapter?.listOperatingProjects !== 'function') return;
    let live = true;
    adapter.listOperatingProjects().then(items => { if (live) setProfiles(items); }, () => {
      if (live) setProfiles(current => current ?? EMPTY_PROFILES);
    });
    return () => { live = false; };
  }, [adapter, revision]);
  return { profiles: profiles ?? EMPTY_PROFILES,
    loading: profiles === null && typeof adapter?.listOperatingProjects === 'function', refresh: () => setRevision(old => old + 1) };
}

export function ProjectChooser({ adapter, busy, onSaved, initialPreset = 'general' }) {
  const [preset, setPreset] = useState(initialPreset);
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
      setPreset(initialPreset);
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

const directionGoals = {
  video: handoffGoals.video,
  office: handoffGoals.office,
  code: handoffGoals.code,
};

export function OperatingDirectionEntry({ adapter, cards = [], registeredProjectCardIds, capability, heading, busy, onHandoff, onProjectCreated, tasks = [], onOpenTask }) {
  const operating = useOperatingProjects(adapter);
  const profiles = new Map(operating.profiles.map(profile => [profile.cardId, profile]));
  const anchors = new Set(registeredProjectCardIds ?? operating.profiles.filter(profile => profile.registered).map(profile => profile.cardId));
  const candidates = groupCardsByProject(cards.filter(card => !card.archivedAt && !card.deletedAt), [], tasks, undefined, anchors)
    .filter(project => project.name).map(project => {
      const card = operatingProjectCard(project);
      return { card, profile: profiles.get(card.id), originalTasks: project.handoffs };
    });
  const [selectedCardId, setSelectedCardId] = useState('');
  const selected = candidates.find(item => item.card.id === selectedCardId) ?? candidates[0];
  const nameCounts = new Map();
  for (const { card } of candidates) nameCounts.set(card.projectName, (nameCounts.get(card.projectName) ?? 0) + 1);
  const label = PROJECT_CAPABILITIES[capability];
  return <section className="operating-direction-entry workspace-page wb-ui-surface" aria-label={`${label}项目与任务`}>
    <header><h2>{heading ?? label}</h2><p>选择现有项目，或新建项目后使用工作台交办。</p></header>
    <ProjectChooser key={capability} adapter={adapter} busy={busy} initialPreset={capability === 'video' ? 'video' : 'general'}
      onSaved={saved => { operating.refresh(); if (saved?.card?.id) setSelectedCardId(saved.card.id); onProjectCreated?.(saved); }} />
    {candidates.length > 0 ? <>
      <label>项目<select value={selected?.card.id ?? ''} onChange={event => setSelectedCardId(event.target.value)}>
        {candidates.map(({ card }) => <option key={card.id} value={card.id}>
          {card.projectName}{nameCounts.get(card.projectName) > 1 ? ` · 编号 ${card.id}` : ''}
        </option>)}
      </select></label>
      {selected && <ProjectCapabilityControls key={`${selected.card.id}:${capability}`} adapter={adapter} card={selected.card} profile={selected.profile} busy={busy}
        builtinGitHub={selected.card.id === 'dsh-workbench-default-card-v1-workbench'} onChange={operating.refresh}
        capabilityFilter={capability}
        onHandoff={(card) => onHandoff?.(card, directionGoals[capability], capability)} />}
    </> : <p role="status">还没有项目。请选择「新建项目」。</p>}
    {capability === 'video' && selected?.originalTasks.length > 0 && <section aria-label="视频原任务">
      <h3>打开视频原任务</h3><ul>{selected.originalTasks.map(task => <li key={task.id}>
        <button className="button" type="button" disabled={busy} onClick={event => onOpenTask?.(task, event.currentTarget)}>
          {task.goal || task.title || task.id}
        </button>
      </li>)}</ul>
    </section>}
  </section>;
}

export function ProjectCapabilityControls({ adapter, card, profile, builtinGitHub, busy, onChange, onHandoff, capabilityFilter }) {
  const [selected, setSelected] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  if (!card || typeof adapter?.addOperatingProjectCapability !== 'function') return null;
  const enabled = new Set(profile?.capabilities.map(item => item.capability));
  if (builtinGitHub) enabled.add('github');
  const options = Object.keys(PROJECT_CAPABILITIES).filter(id => id !== 'video' && (!capabilityFilter || id === capabilityFilter) && !enabled.has(id));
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
    {(!capabilityFilter || capabilityFilter === 'video') && <VideoAgentComboCatalog enabled={enabled.has('video')} team={team} busy={busy || working}
      onEnable={async () => { await adapter.addOperatingProjectCapability({ cardId: card.id, capability: 'video' }); onChange(); }} />}
    {[...enabled].filter(id => handoffGoals[id] && (!capabilityFilter || id === capabilityFilter)).map(id => <button className="button" key={id} type="button" disabled={busy}
      onClick={() => onHandoff?.(card, handoffGoals[id], id)}>交办{PROJECT_CAPABILITIES[id]}</button>)}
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
