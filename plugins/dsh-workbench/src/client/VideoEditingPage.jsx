import React, { useEffect, useState } from 'react';
import './video-editing-page.css';
import { assessVideoEditingReadiness, videoMp4DeliveryForHandoff } from '../shared/video-editing-readiness.mjs';

const STORAGE_KEY = 'dsh-workbench-video-settings-v1';
const ASPECT_RATIOS = ['9:16', '16:9', '1:1'];
const DURATIONS = [15, 30, 45, 60, 90, 120];
const RESOLUTIONS = ['720p', '1080p'];
const CATEGORIES = ['全部', '口播与访谈', '游戏', '日常与教程'];
const TEMPLATES = [
  { id: 'talking-head', name: '口播精剪', category: '口播与访谈', rule: '保留完整观点，压缩长停顿。',
    aspectRatio: '9:16', duration: 45, subtitles: true, cutSilence: true },
  { id: 'game-highlights', name: '游戏高光', category: '游戏', rule: '围绕标记时刻，保留事件前后画面。',
    aspectRatio: '16:9', duration: 30, subtitles: false, cutSilence: false },
  { id: 'daily-video', name: '日常短片', category: '日常与教程', rule: '按场景组织镜头，保留环境声。',
    aspectRatio: '9:16', duration: 30, subtitles: false, cutSilence: false },
  { id: 'interview-clip', name: '访谈切片', category: '口播与访谈', rule: '保留关键提问与完整回答。',
    aspectRatio: '9:16', duration: 60, subtitles: true, cutSilence: true },
  { id: 'screen-tutorial', name: '录屏教程', category: '日常与教程', rule: '保留操作前后的画面，压缩等待。',
    aspectRatio: '16:9', duration: 90, subtitles: true, cutSilence: false },
];

function templateSettings({ aspectRatio, duration, subtitles, cutSilence }) {
  return { aspectRatio, duration, resolution: '1080p', subtitles, cutSilence };
}

function readPreferences() {
  const defaults = templateSettings(TEMPLATES[0]);
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    const template = TEMPLATES.find(item => item.id === saved?.templateId) ?? TEMPLATES[0];
    const fallback = templateSettings(template);
    const stored = saved?.settings;
    if (!stored) return { templateId: template.id, settings: fallback };
    return { templateId: template.id, settings: {
      aspectRatio: ASPECT_RATIOS.includes(stored.aspectRatio) ? stored.aspectRatio : fallback.aspectRatio,
      duration: DURATIONS.includes(stored.duration) ? stored.duration : fallback.duration,
      resolution: RESOLUTIONS.includes(stored.resolution) ? stored.resolution : fallback.resolution,
      subtitles: typeof stored.subtitles === 'boolean' ? stored.subtitles : fallback.subtitles,
      cutSilence: typeof stored.cutSilence === 'boolean' ? stored.cutSilence : fallback.cutSilence,
    } };
  } catch {
    return { templateId: TEMPLATES[0].id, settings: defaults };
  }
}

const blockerLabels = {
  'missing-role': '项目缺少可承接的启用成员',
  'source-selection-required': '请先选择本次要剪辑的 MP4 素材',
  'video-tool-unavailable': '当前没有可用且声明支持 MP4 输出的剪辑工具',
  'task-permission-mismatch': '素材授权未绑定到此项目和原任务',
  'source-permission-missing': '指定素材尚未获得此任务的读取授权',
  'output-permission-missing': '成片目录尚未获得此任务的写入授权',
};
const roleLabels = { director: '剪辑统筹', footage: '素材整理', editor: '视频剪辑', contentReviewer: '内容审核' };

export function VideoEditingPage({ projectName, handoffId, agents = [], videoTool, authorization,
  selectedSourcePath = null, onSelectSource, outputDirectory, onSelectOutputDirectory,
  artifacts = [], playback = null, renderStatus = null, rendering = false,
  onRenderOriginalTask, onOpenOriginalTask, onOpenArtifact, onPlaybackError, onProvisionTeam, onRecheckTools,
  onRequestPathAuthorization, toolsRefreshing = false, teamUpdating = false, settingsOnly = false }) {
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [{ templateId, settings }, setPreferences] = useState(readPreferences);
  const [status, setStatus] = useState('');
  const [ownerConfirmed, setOwnerConfirmed] = useState(false);
  const subtitlesAvailable = videoTool?.features?.includes('local-subtitles') === true;
  useEffect(() => setOwnerConfirmed(false), [handoffId, selectedSourcePath, outputDirectory]);
  const current = TEMPLATES.find(template => template.id === templateId);
  const visible = category === CATEGORIES[0] ? TEMPLATES : TEMPLATES.filter(template => template.category === category);
  const customized = Object.entries(templateSettings(current)).some(([key, value]) => settings[key] !== value);
  const readiness = assessVideoEditingReadiness({ projectName, handoffId, agents, tool: videoTool,
    authorization, sourcePaths: selectedSourcePath ? [selectedSourcePath] : [], outputDirectory });
  const delivery = videoMp4DeliveryForHandoff({ handoffId, artifacts, playback });
  const verifiedArtifacts = artifacts.filter(item => item.handoffId === handoffId && item.status === 'verified');
  const save = (next, feedback = '') => {
    setPreferences(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      setStatus(feedback);
    } catch {
      setStatus('无法保存剪辑设置。离开此页后将恢复上次设置。');
    }
  };
  const change = (key, value) => save({ templateId, settings: { ...settings, [key]: value } });
  const apply = (template) => save({ templateId: template.id, settings: templateSettings(template) },
    '已应用' + template.name);

  return <section className="workspace-page wb-ui-surface video-editing-page" aria-labelledby="video-editing-title">
    <header className="workspace-page-heading">
      <h2 id="video-editing-title">视频剪辑</h2>
      <span className="video-engine-status">{settingsOnly ? '模板与参数设置' : readiness.toolReady ? 'MP4 渲染工具可用' : '剪辑引擎待接入'}</span>
    </header>
    <div className="video-editing-layout">
      <section className="video-template-library" aria-labelledby="video-template-title">
        <h3 id="video-template-title">剪辑模板</h3>
        <div className="video-template-filters" role="group" aria-label="模板分类">
          {CATEGORIES.map(item => <button key={item} className="button" type="button"
            aria-pressed={category === item} onClick={() => setCategory(item)}>{item}</button>)}
        </div>
        <div className="video-template-grid">
          {visible.map(template => {
            const selected = template.id === templateId;
            const applied = selected && !customized;
            return <article className="video-template-card" key={template.id} data-selected={selected}>
              <div className="video-template-format">{template.aspectRatio} · {template.duration} 秒</div>
              <h4>{template.name}</h4>
              <p>{template.rule}</p>
              <button className="button" type="button" disabled={applied}
                aria-label={(applied ? '已应用' : selected ? '重置为' : '应用') + template.name}
                onClick={() => apply(template)}>{applied ? '已应用' : selected ? '恢复模板设置' : '应用模板'}</button>
            </article>;
          })}
        </div>
      </section>
      <section className="video-editing-settings" aria-labelledby="video-settings-title">
        <h3 id="video-settings-title">基础设置</h3>
        <p className="video-current-template">{current.name}{customized && ' · 已调整'}</p>
        <div className="video-setting-fields">
          <label>画面比例
            <select value={settings.aspectRatio} onChange={event => change('aspectRatio', event.target.value)}>
              {ASPECT_RATIOS.map(value => <option value={value} key={value}>{value}</option>)}
            </select>
          </label>
          <label>目标时长
            <select value={settings.duration} onChange={event => change('duration', Number(event.target.value))}>
              {DURATIONS.map(value => <option value={value} key={value}>{value} 秒</option>)}
            </select>
          </label>
          <label>导出清晰度
            <select value={settings.resolution} onChange={event => change('resolution', event.target.value)}>
              {RESOLUTIONS.map(value => <option value={value} key={value}>{value}</option>)}
            </select>
          </label>
          <label className="video-setting-toggle">
            <input type="checkbox" checked={settings.subtitles} onChange={event => change('subtitles', event.target.checked)} />
            自动字幕
          </label>
          <label className="video-setting-toggle">
            <input type="checkbox" checked={settings.cutSilence} onChange={event => change('cutSilence', event.target.checked)} />
            压缩长停顿
          </label>
        </div>
        <div className="video-setting-status" role="status">{status}</div>
      </section>
    </div>
    {!settingsOnly && <section aria-labelledby="video-team-title">
      <h3 id="video-team-title">剪辑组与任务交付</h3>
      <p role="status">{readiness.status === 'provisioned'
        ? '已找到项目成员、剪辑工具和任务授权。实际成片仍须完成文件核验与播放检查。'
        : '剪辑尚未就绪；请在原任务补齐下列缺项后继续。'}</p>
      {readiness.blockers.length > 0 && <ul aria-label="剪辑就绪缺项">{readiness.blockers.map((blocker, index) =>
        <li key={`${blocker.key}-${index}`}>{blockerLabels[blocker.key] ?? blocker.key}
          {blocker.roleKey ? `：${roleLabels[blocker.roleKey] ?? blocker.roleKey}` : ''}
          {blocker.path ? `：${blocker.path}` : ''}</li>)}</ul>}
      {readiness.missingRoles.length > 0 && <button className="button" type="button" disabled={!onProvisionTeam || teamUpdating || rendering}
        onClick={onProvisionTeam}>{teamUpdating ? '正在补齐同项目团队…' : '在本项目重新核对并补齐视频团队'}</button>}
      {!readiness.toolReady && <section aria-label="视频工具配置">
        <p role="status">{videoTool?.status === 'configured-invalid'
          ? '本机视频工具配置存在缺项或摘要不匹配。'
          : '当前 Host 未发现摘要锁定且可用的 FFmpeg 与 ffprobe。'}</p>
        <button className="button" type="button" disabled={!onRecheckTools || toolsRefreshing || rendering}
          onClick={onRecheckTools}>{toolsRefreshing ? '正在核对…' : '重新核对工具'}</button>
        <details><summary>查看配置说明</summary>
          <p>在本机 DSH 启动环境配置 FFmpeg 和 ffprobe 的绝对路径及 SHA-256 摘要，然后重启 DSH。此页只核对当前 Host 已加载的配置。</p>
          <ul><li>DSH_VIDEO_FFMPEG_PATH</li><li>DSH_VIDEO_FFMPEG_SHA256</li>
            <li>DSH_VIDEO_FFPROBE_PATH</li><li>DSH_VIDEO_FFPROBE_SHA256</li></ul>
          <p>自动字幕还需配置 DSH_VIDEO_WHISPER_PATH、DSH_VIDEO_WHISPER_SHA256、DSH_VIDEO_WHISPER_MODEL_PATH 和 DSH_VIDEO_WHISPER_MODEL_SHA256。</p>
        </details>
      </section>}
      {readiness.blockers.some(blocker => blocker.key === 'source-selection-required'
        || blocker.key === 'source-permission-missing' || blocker.key === 'output-permission-missing'
        || blocker.key === 'task-permission-mismatch') && <button className="button" type="button"
          disabled={!onRequestPathAuthorization || rendering} onClick={onRequestPathAuthorization}>
        回到此原任务确认素材与输出范围
      </button>}
      <div>
        {onSelectSource && <button className="button" type="button" disabled={!handoffId || rendering}
          onClick={() => onSelectSource(handoffId)}>选择本次 MP4 素材</button>}
        {selectedSourcePath && <code>{selectedSourcePath}</code>}
        {onSelectOutputDirectory && <button className="button" type="button" disabled={!handoffId || rendering}
          onClick={() => onSelectOutputDirectory(handoffId)}>选择受控成片目录</button>}
        {outputDirectory && <code>{outputDirectory}</code>}
      </div>
      {!onSelectSource && <p>Host 未提供单文件选择器；Owner 可在本任务内填写 MP4 绝对路径。</p>}
      <label><input type="checkbox" checked={ownerConfirmed} disabled={!handoffId || rendering}
        onChange={event => setOwnerConfirmed(event.target.checked)} />我已确认在原任务授权范围内读取所选素材并写入成片目录</label>
      {handoffId && settings.subtitles && !subtitlesAvailable && <p role="status">
        自动字幕需要已配置的本机 Whisper 程序和语音模型。可取消自动字幕，继续剪辑其他设置。
      </p>}
      <button className="button button-primary" type="button"
        disabled={!handoffId || readiness.status !== 'provisioned' || (settings.subtitles && !subtitlesAvailable)
          || !ownerConfirmed || rendering || !onRenderOriginalTask}
        onClick={() => onRenderOriginalTask?.({ handoffId, ownerConfirmed: true, sourcePath: selectedSourcePath,
          outputDirectory, profile: { aspectRatio: settings.aspectRatio, resolution: settings.resolution,
            durationSeconds: settings.duration, subtitles: settings.subtitles, cutSilence: settings.cutSilence } })}>
        {rendering ? '正在剪辑…' : '在原任务剪辑 MP4'}
      </button>
      {renderStatus && <p role={renderStatus.status === 'failed' ? 'alert' : 'status'}>
        {renderStatus.status === 'playable' ? '成片已关联原任务并可播放。'
          : renderStatus.reason === 'video-team-incomplete' ? '原项目剪辑团队未齐备。请在本任务补齐成员后重试。'
            : ['task-scope-not-approved', 'task-authorization-changed', 'source-changed-during-render'].includes(renderStatus.reason)
              ? '素材或成片目录授权已失效。请在原任务重新确认路径。'
            : renderStatus.reason === 'ffmpeg-not-configured' ? '未配置可信的本机 FFmpeg。'
            : renderStatus.reason === 'local-subtitle-tool-unavailable' ? '本机 Whisper 或模型的文件摘要不匹配，请核对配置。'
              : renderStatus.reason === 'selected-feature-needs-audio' ? '自动字幕与长停顿压缩需要含音轨的素材。'
                : renderStatus.reason === 'silence-audio-video-offset' ? '素材的音画时间轴不一致。可关闭长停顿压缩，保留原音画关系。'
                : renderStatus.reason === 'local-subtitle-timing-invalid' ? '未取得可用的字幕时间轴。可关闭字幕重试。'
              : renderStatus.status === 'failed' ? `剪辑未完成：${renderStatus.reason}`
                : renderStatus.status === 'awaiting-playback' ? 'MP4 已核验并关联原任务，播放入口待接通。'
                  : renderStatus.status === 'awaiting-task-record' ? 'MP4 已核验，原任务交付回执待保存。'
                    : renderStatus.status === 'blocked' ? `尚未开始：${renderStatus.reason}` : renderStatus.status}</p>}
      <p>交付状态：{delivery.status === 'playable' ? '原任务中的 MP4 已核验并可播放'
        : delivery.status === 'artifact-unverified' ? '发现 MP4 文件，但尚未核验'
          : delivery.status === 'playback-unavailable' ? 'MP4 文件已核验，原任务播放入口未就绪'
            : '原任务尚无已核验的 MP4 文件'}</p>
      {delivery.status === 'playable' && <>
        <video controls preload="metadata" src={delivery.playback.url} onError={onPlaybackError} aria-label="原任务已核验的 MP4 成片" />
        {delivery.artifact.media?.subtitles && <p>成片已写入本机生成的字幕。</p>}
        {typeof delivery.artifact.media?.silenceRemovedSeconds === 'number' &&
          <p>已压缩长停顿 {delivery.artifact.media.silenceRemovedSeconds} 秒。</p>}
        {delivery.playback.downloadUrl && <a href={delivery.playback.downloadUrl} rel="noreferrer">下载 MP4</a>}
      </>}
      {onOpenArtifact && verifiedArtifacts.length === 1 && <button className="button" type="button" disabled={rendering}
        onClick={() => onOpenArtifact(verifiedArtifacts[0].attemptId)}>{delivery.status === 'playable' ? '重新打开成片' : '打开成片'}</button>}
      {onOpenArtifact && verifiedArtifacts.length > 1 && <details>
        <summary>成片版本</summary>
        <ul>{verifiedArtifacts.map((item, index) => <li key={item.attemptId}>
          <button className="button" type="button" disabled={rendering}
            onClick={() => onOpenArtifact(item.attemptId)}>{index === 0 ? '打开最新成片' : `打开较早成片 ${index}`}</button>
        </li>)}</ul>
      </details>}
      {handoffId && onOpenOriginalTask && <button className="button" type="button"
        onClick={() => onOpenOriginalTask(handoffId)}>打开原任务</button>}
    </section>}
  </section>;
}
