import React, { useEffect, useState } from 'react';
import { VideoEditingPage } from './VideoEditingPage.jsx';

export function VideoEditingTaskPanel({ adapter, handoffId, projectName, agents = [], onOpenOriginalTask }) {
  const [taskState, setTaskState] = useState(null);
  const [selectedSourcePath, setSelectedSourcePath] = useState(null);
  const [outputDirectory, setOutputDirectory] = useState(null);
  const [playback, setPlayback] = useState(null);
  const [renderStatus, setRenderStatus] = useState(null);
  const [rendering, setRendering] = useState(false);
  const [issue, setIssue] = useState(null);
  const [paths, setPaths] = useState({ sourcePath: '', outputDirectory: '' });
  const [confirmPaths, setConfirmPaths] = useState(false);

  const refresh = async (sourcePath = selectedSourcePath, outputDir = outputDirectory) => {
    if (!adapter?.getTaskState || !handoffId) return;
    const state = await adapter.getTaskState({ handoffId, sourcePath, outputDirectory: outputDir });
    setTaskState(state);
    setIssue(null);
    const latest = state.artifacts?.find(item => item.status === 'verified');
    if (latest && adapter.openArtifact) {
      const opened = await adapter.openArtifact({ handoffId, attemptId: latest.attemptId });
      if (opened.status === 'playable') setPlayback(opened.playback);
    }
  };

  useEffect(() => {
    let current = true;
    if (!adapter?.getTaskState || !handoffId) return undefined;
    const load = async () => {
      try {
        const state = await adapter.getTaskState({ handoffId, sourcePath: selectedSourcePath, outputDirectory });
        if (!current) return;
        setTaskState(state);
        const source = state.authorization?.readPaths?.[0] ?? null;
        const directory = state.authorization?.writeDirectory ?? null;
        setSelectedSourcePath(source);
        setOutputDirectory(directory);
        setPaths({ sourcePath: source ?? '', outputDirectory: directory ?? '' });
        setIssue(null);
        const latest = state.artifacts?.find(item => item.status === 'verified');
        if (latest && adapter.openArtifact) {
          const opened = await adapter.openArtifact({ handoffId, attemptId: latest.attemptId });
          if (current && opened.status === 'playable') setPlayback(opened.playback);
        }
      } catch {
        if (current) setIssue('无法读取此原任务的视频能力或交付记录。');
      }
    };
    void load();
    return () => { current = false; };
  }, [adapter, handoffId]);

  if (!adapter) return <p role="status">视频剪辑 Host 接口尚未接入。</p>;
  if (!handoffId) return <p role="status">请从原任务打开视频剪辑。</p>;

  const selectSource = async () => {
    setPlayback(null);
    setRenderStatus(null);
    try {
      const selected = await adapter.selectVideoSource?.({ handoffId });
      if (typeof selected === 'string' && selected) {
        setSelectedSourcePath(selected);
        await refresh(selected, outputDirectory);
      }
    } catch { setIssue('素材选择未完成，请回到原任务重试。'); }
  };
  const selectOutput = async () => {
    setPlayback(null);
    setRenderStatus(null);
    try {
      const selected = await adapter.selectOutputDirectory?.({ handoffId });
      if (typeof selected === 'string' && selected) {
        setOutputDirectory(selected);
        await refresh(selectedSourcePath, selected);
      }
    } catch { setIssue('成片目录选择未完成，请回到原任务重试。'); }
  };
  const render = async request => {
    if (!adapter.renderVideo) return setRenderStatus({ status: 'blocked', reason: 'video-renderer-not-connected' });
    setRendering(true);
    setRenderStatus({ status: 'running' });
    setPlayback(null);
    try {
      const result = await adapter.renderVideo(request);
      setRenderStatus(result);
      if (result.status === 'playable') setPlayback(result.playback);
      await refresh();
    } catch {
      setRenderStatus({ status: 'failed', reason: 'host-video-action-failed' });
    } finally { setRendering(false); }
  };

  return <>
    {typeof adapter.preparePaths === 'function' && <details className="video-original-paths">
      <summary>授权本次素材和输出目录</summary>
      <form onSubmit={async event => {
        event.preventDefault();
        if (!confirmPaths || rendering) return;
        setIssue(null);
        try {
          const saved = await adapter.preparePaths({ handoffId, ...paths, confirmed: true });
          setSelectedSourcePath(saved.sourcePath);
          setOutputDirectory(saved.outputDirectory);
          setConfirmPaths(false);
          await refresh(saved.sourcePath, saved.outputDirectory);
        } catch { setIssue('路径未获确认。请核对所选 MP4 与成片目录。'); }
      }}>
        <label>MP4 素材路径<input value={paths.sourcePath} onChange={event => {
          setConfirmPaths(false); setPaths(old => ({ ...old, sourcePath: event.target.value }));
        }} /></label>
        <label>成片目录<input value={paths.outputDirectory} onChange={event => {
          setConfirmPaths(false); setPaths(old => ({ ...old, outputDirectory: event.target.value }));
        }} /></label>
        <label><input type="checkbox" checked={confirmPaths} onChange={event => setConfirmPaths(event.target.checked)} />
          允许原任务读取这份素材并在成片目录创建新文件</label>
        <button className="button" type="submit" disabled={!confirmPaths || rendering || !paths.sourcePath || !paths.outputDirectory}>确认路径</button>
      </form>
    </details>}
    {issue && <p role="alert">{issue}</p>}
    <VideoEditingPage projectName={projectName} handoffId={handoffId} agents={agents}
      videoTool={taskState?.videoTool} authorization={taskState?.authorization}
      selectedSourcePath={selectedSourcePath} outputDirectory={outputDirectory}
      artifacts={taskState?.artifacts ?? []} playback={playback} renderStatus={renderStatus} rendering={rendering}
      onOpenArtifact={async attemptId => {
        try {
          const result = await adapter.openArtifact({ handoffId, attemptId });
          if (result.status !== 'playable') throw new Error('video-artifact-unavailable');
          setPlayback(result.playback);
          setIssue(null);
        } catch { setIssue('这版成片暂时无法打开，请检查原文件与剪辑工具。'); }
      }}
      onSelectSource={adapter.selectVideoSource ? selectSource : null}
      onSelectOutputDirectory={adapter.selectOutputDirectory ? selectOutput : null}
      onRenderOriginalTask={adapter.renderVideo ? render : null} onOpenOriginalTask={onOpenOriginalTask} />
  </>;
}
