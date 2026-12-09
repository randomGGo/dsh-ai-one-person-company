import React, { useEffect, useRef, useState } from 'react';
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
  const [toolsRefreshing, setToolsRefreshing] = useState(false);
  const [teamUpdating, setTeamUpdating] = useState(false);
  const [actionStatus, setActionStatus] = useState('');
  const pathAuthorization = useRef(null);
  const taskAgents = taskState?.videoTeam?.map(member => ({ ...member, projectName,
    roleLabel: { director: '导演', footage: '素材整理', editor: '视频剪辑', contentReviewer: '内容审核' }[member.role] })) ?? agents;

  const refresh = async (sourcePath = selectedSourcePath, outputDir = outputDirectory) => {
    if (!adapter?.getTaskState || !handoffId) return;
    const state = await adapter.getTaskState({ handoffId, sourcePath, outputDirectory: outputDir });
    setTaskState(state);
    setIssue(null);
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
    setRenderStatus(null);
    try {
      const selected = await adapter.selectVideoSource?.({ handoffId });
      if (typeof selected === 'string' && selected) {
        setSelectedSourcePath(selected);
        await refresh(selected, outputDirectory);
      }
    } catch { setIssue('素材选择未完成，请回到原任务重试。'); }
  };
  const render = async request => {
    if (!adapter.renderVideo) return setRenderStatus({ status: 'blocked', reason: 'video-renderer-not-connected' });
    setRendering(true);
    setRenderStatus({ status: 'running' });
    try {
      const result = await adapter.renderVideo(request);
      setRenderStatus(result);
      if (result.status === 'playable') setPlayback(result.playback);
      await refresh();
    } catch {
      setRenderStatus({ status: 'failed', reason: 'host-video-action-failed' });
    } finally { setRendering(false); }
  };

  const recheckTools = async () => {
    setToolsRefreshing(true);
    setActionStatus('');
    try {
      await refresh();
      setActionStatus('已重新核对当前 Host 的工具配置，仍在此原任务中。');
    } catch {
      setIssue('工具状态核对失败；原任务仍保持打开，请重试。');
    } finally { setToolsRefreshing(false); }
  };
  const provisionTeam = async () => {
    if (!adapter.ensureProjectVideoTeam) return;
    setTeamUpdating(true);
    setActionStatus('');
    try {
      await adapter.ensureProjectVideoTeam({ handoffId });
      await refresh();
      setActionStatus('已在同一项目重新核对团队，原任务仍保持打开。');
    } catch {
      setIssue('团队尚未补齐。请确认 Owner 权限及原任务所属项目后重试。');
    } finally { setTeamUpdating(false); }
  };
  const chooseOutputDirectoryForAuthorization = async () => {
    try {
      const selected = await adapter.selectOutputDirectory({ handoffId });
      if (typeof selected === 'string' && selected) {
        setConfirmPaths(false);
        setPaths(old => ({ ...old, outputDirectory: selected }));
        setActionStatus('已选目录，尚未授权。核对路径并勾选确认后再提交。');
      }
    } catch { setIssue('目录选择未完成；此原任务仍保持打开。'); }
  };

  return <>
    {typeof adapter.preparePaths === 'function' && <details ref={pathAuthorization} className="video-original-paths">
      <summary>授权本次素材和输出目录</summary>
      <p>此表单绑定原任务 {handoffId}。仅 Owner 确认后，Host 才会校验本地 MP4 与受控输出目录。</p>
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
        {taskState?.canSelectOutputDirectory === true && typeof adapter.selectOutputDirectory === 'function' &&
          <button className="button" type="button" disabled={rendering}
            onClick={chooseOutputDirectoryForAuthorization}>选择成片目录</button>}
        <label><input type="checkbox" checked={confirmPaths} onChange={event => setConfirmPaths(event.target.checked)} />
          允许原任务读取这份素材并在成片目录创建新文件</label>
        <button className="button" type="submit" disabled={!confirmPaths || rendering || !paths.sourcePath || !paths.outputDirectory}>确认路径</button>
      </form>
    </details>}
    {issue && <p role="alert">{issue}</p>}
    {actionStatus && <p role="status">{actionStatus}</p>}
    <VideoEditingPage projectName={projectName} handoffId={handoffId} agents={taskAgents}
      videoTool={taskState?.videoTool} authorization={taskState?.authorization}
      selectedSourcePath={selectedSourcePath} outputDirectory={outputDirectory}
      artifacts={taskState?.artifacts ?? []} playback={playback} renderStatus={renderStatus} rendering={rendering}
      onOpenArtifact={async attemptId => {
        try {
          const result = await adapter.openArtifact({ handoffId, attemptId });
          if (result.status !== 'playable') {
            if (result.reason === 'video-artifact-changed-or-invalid' || result.reason === 'video-artifact-path-changed'
              || result.reason === 'video-artifact-path-missing') {
              const selected = taskState?.artifacts?.find(item => item.attemptId === attemptId);
              if (selected?.path === playback?.artifactPath) setPlayback(null);
              setIssue('这版成片的文件已移动或内容已变化。请恢复原文件或打开其他版本。');
              return;
            }
            throw new Error('video-artifact-unavailable');
          }
          setPlayback(result.playback);
          setIssue(null);
        } catch { setIssue('这版成片暂时无法打开，请检查原文件后重试。'); }
      }}
      onPlaybackError={() => {
        setPlayback(null);
        setIssue('成片播放链接已失效或文件无法读取。请重新打开成片。');
      }}
      onSelectSource={adapter.selectVideoSource ? selectSource : null}
      onSelectOutputDirectory={null}
      onRenderOriginalTask={adapter.renderVideo ? render : null} onOpenOriginalTask={onOpenOriginalTask}
      onProvisionTeam={adapter.ensureProjectVideoTeam ? provisionTeam : null}
      onRecheckTools={recheckTools} toolsRefreshing={toolsRefreshing} teamUpdating={teamUpdating}
      onRequestPathAuthorization={() => { if (pathAuthorization.current) pathAuthorization.current.open = true; }} />
  </>;
}
