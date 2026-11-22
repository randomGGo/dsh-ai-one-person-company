import { useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { DocDetail } from '../../../shared/types';
import { formatBytes, formatDateTime } from '../lib/format';
import { isWikiUrl, remarkWikiLinks, wikiTarget } from '../lib/remark-wiki';

interface MarkdownViewProps {
  doc: DocDetail;
  onOpenWiki: (target: string) => void;
  onOpenRelative: (target: string) => void;
}

/**
 * 正文内本地图片。
 *
 * 渲染层**不再**把 Markdown 图片转成 `file:///`：那会绕过主进程的目录策略与索引范围
 * （历史缺陷：正文可加载策略禁止目录中的图片）。现在只把「相对于当前文档的引用」交给
 * 主进程，由主进程按同一套可信读取边界校验最终目标后返回 data URL；被拒绝时显示说明。
 */
function MarkdownImage({ fromDocRelPath, src, alt }: { fromDocRelPath: string; src: string; alt: string }) {
  const [state, setState] = useState<
    { status: 'loading' } | { status: 'ready'; dataUrl: string; relPath: string } | { status: 'rejected'; reason: string }
  >({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    window.aiwb
      .readResource(fromDocRelPath, src)
      .then((resource) => {
        if (!cancelled) {
          setState({ status: 'ready', dataUrl: resource.dataUrl, relPath: resource.relPath });
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          const message = reason instanceof Error ? reason.message : String(reason);
          setState({ status: 'rejected', reason: message });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fromDocRelPath, src]);

  if (state.status === 'loading') {
    return <span className="md-image-fallback">正在读取本地图片…</span>;
  }
  if (state.status === 'rejected') {
    return (
      <span className="md-image-fallback" title={`${src} — ${state.reason}`}>
        图片未加载（策略拒绝）：{alt || src}
      </span>
    );
  }
  return (
    <figure className="md-figure">
      <img src={state.dataUrl} alt={alt} loading="lazy" />
      <figcaption>
        {alt && <span>{alt}</span>}
        <span className="md-figure-source">{state.relPath}</span>
      </figcaption>
    </figure>
  );
}

export function MarkdownView({ doc, onOpenWiki, onOpenRelative }: MarkdownViewProps) {
  const frontmatterEntries = useMemo(
    () => Object.entries(doc.frontmatter).filter(([, value]) => value.length > 0),
    [doc.frontmatter],
  );

  return (
    <article className="doc">
      <header className="doc-header">
        <div className="doc-title-row">
          <h1 className="doc-title">{doc.title}</h1>
          <span className="chip chip-muted">只读</span>
        </div>
        <div className="doc-meta">
          <span className="mono">{doc.relPath}</span>
          <span className="dot-sep" />
          <span>{formatDateTime(doc.modifiedAt)}</span>
          <span className="dot-sep" />
          <span>{formatBytes(doc.bytes)}</span>
          <span className="dot-sep" />
          <span>{doc.lineCount} 行</span>
        </div>
        {frontmatterEntries.length > 0 && (
          <dl className="frontmatter">
            {frontmatterEntries.map(([key, value]) => (
              <div className="frontmatter-row" key={key}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        )}
        <p className="source-note">
          正文来自档案原文（只读渲染，不执行其中的 HTML / 脚本，不写回档案）。
        </p>
      </header>

      {doc.truncated && (
        <p className="banner banner-warn">文件超过显示上限，以下内容为截断预览。</p>
      )}

      <div className="markdown-body">
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkWikiLinks]}
          urlTransform={(url) => url}
          components={{
            a({ href, children }) {
              if (href && isWikiUrl(href)) {
                const target = wikiTarget(href);
                return (
                  <button
                    type="button"
                    className="md-link md-link-wiki"
                    title={`档案引用：${target}`}
                    onClick={() => onOpenWiki(target)}
                  >
                    {children}
                  </button>
                );
              }
              if (/^https?:/i.test(href ?? '')) {
                return (
                  <span className="md-link md-link-external" title={`外部链接未在应用内打开：${href}`}>
                    {children}
                  </span>
                );
              }
              if (href) {
                return (
                  <button
                    type="button"
                    className="md-link"
                    title={`档案内引用：${href}`}
                    onClick={() => onOpenRelative(href)}
                  >
                    {children}
                  </button>
                );
              }
              return <span>{children}</span>;
            },
            img({ src, alt }) {
              if (typeof src !== 'string' || src.length === 0) {
                return <span className="md-image-fallback">图片引用为空：{alt || '（无说明）'}</span>;
              }
              return <MarkdownImage fromDocRelPath={doc.relPath} src={src} alt={alt ?? ''} />;
            },
            table({ children }) {
              return (
                <div className="md-table-wrap">
                  <table>{children}</table>
                </div>
              );
            },
            pre({ children }) {
              return <pre className="md-pre">{children}</pre>;
            },
            code({ className, children }) {
              if (className && className.startsWith('language-')) {
                return <code className={className}>{children}</code>;
              }
              return <code className="md-code-inline">{children}</code>;
            },
            input({ checked }) {
              // GFM 任务列表只读展示：不渲染真实表单控件，避免误以为可编辑
              return <span className={`md-check ${checked ? 'on' : ''}`} aria-hidden="true" />;
            },
            textarea({ children }) {
              return <span className="md-image-fallback">{children}</span>;
            },
          }}
        >
          {doc.raw}
        </ReactMarkdown>
      </div>
    </article>
  );
}
