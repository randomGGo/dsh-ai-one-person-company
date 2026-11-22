import { useEffect, useRef, useState } from 'react';

import type {
  AppInfo,
  ArchiveCategoryId,
  DocDetail,
  DocMeta,
  OverviewData,
  SearchHit,
} from '../../../shared/types';
import { CATEGORY_LABEL, CATEGORY_ORDER, formatDateTime } from '../lib/format';
import { MarkdownView } from '../components/MarkdownView';
import { Chip, EmptyState, PathLine } from '../components/ui';

interface ArchivePageProps {
  info: AppInfo | null;
  overview: OverviewData;
  initialCategory?: ArchiveCategoryId;
  initialDoc?: string;
  onToast: (message: string) => void;
}

const POLICY_LABEL: Record<string, string> = {
  indexed: '已索引',
  'listed-only': '仅登记',
  blocked: '禁止访问',
};

export function ArchivePage({
  info,
  overview,
  initialCategory,
  initialDoc,
  onToast,
}: ArchivePageProps) {
  const [category, setCategory] = useState<ArchiveCategoryId>(initialCategory ?? 'projects');
  const [docs, setDocs] = useState<DocMeta[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [doc, setDoc] = useState<DocDetail | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  // 当前结果对应的关键词；只有它与输入一致时才算「检索完成」
  const [resultQuery, setResultQuery] = useState<string | null>(null);
  const bootstrapped = useRef(false);

  const categoryInfo = overview.categories.find((item) => item.id === category);
  const policy = categoryInfo?.policy ?? 'indexed';

  const openDoc = (relPath: string) => {
    setDocLoading(true);
    window.aiwb
      .readDoc(relPath)
      .then((value) => {
        setDoc(value);
        setDocLoading(false);
        if (value.category !== category) setCategory(value.category);
      })
      .catch((reason: unknown) => {
        setDocLoading(false);
        onToast(`打开失败：${reason instanceof Error ? reason.message : String(reason)}`);
      });
  };

  // 初次进入（含从总览/项目页跳转过来的文档）只处理一次
  useEffect(() => {
    if (bootstrapped.current) return;
    bootstrapped.current = true;
    if (initialDoc) openDoc(initialDoc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDoc]);

  // 分类列表
  useEffect(() => {
    if (policy !== 'indexed') {
      setDocs([]);
      return;
    }
    let cancelled = false;
    setListLoading(true);
    window.aiwb
      .categoryDocs(category)
      .then((value) => {
        if (!cancelled) setDocs(value);
      })
      .catch((reason: unknown) => {
        if (!cancelled) onToast(`读取分类失败：${String(reason)}`);
      })
      .finally(() => {
        if (!cancelled) setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, policy]);

  // 检索（本地索引，250ms 防抖）
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      setHits([]);
      setResultQuery(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    // 查询变化时立即清空上一轮结果，避免旧结果挂在新关键词下显示
    setHits([]);
    setSearching(true);
    const timer = window.setTimeout(() => {
      window.aiwb
        .search(trimmed)
        .then((value) => {
          if (!cancelled) {
            setHits(value);
            setResultQuery(trimmed);
            setSearching(false);
          }
        })
        .catch((reason: unknown) => {
          if (!cancelled) {
            setSearching(false);
            onToast(`检索失败：${String(reason)}`);
          }
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const resolveAndOpen = (target: string) => {
    if (!doc) return;
    window.aiwb
      .resolveLink(doc.relPath, target)
      .then((relPath) => {
        if (relPath) openDoc(relPath);
        else onToast(`未能在已索引范围定位引用：${target}`);
      })
      .catch((reason: unknown) => onToast(`解析引用失败：${String(reason)}`));
  };

  const isSearching = query.trim().length > 0;
  const trimmedQuery = query.trim();
  // 只有当结果属于当前关键词时才认为检索完成（防抖期间仍显示「检索中」）
  const searchDone = resultQuery === trimmedQuery;

  return (
    <div className="page archive-page">
      <div className="page-intro">
        <div>
          <h1 className="page-title">档案知识</h1>
          <p className="page-subtitle">
            只读浏览与检索四类正式档案，正文来自 Markdown 原文；不复制成第二权威，不写回。
          </p>
        </div>
        <div className="page-intro-meta">
          <Chip tone="cyan">只读</Chip>
          {info && <span className="mono small">{info.archiveRoot}</span>}
        </div>
      </div>

      <div className="archive-layout">
        <aside className="archive-categories">
          {CATEGORY_ORDER.map((id) => {
            const item = overview.categories.find((entry) => entry.id === id);
            if (!item) return null;
            return (
              <button
                key={id}
                type="button"
                className={`category-button ${category === id ? 'active' : ''}`}
                onClick={() => {
                  setCategory(id);
                  setDoc(null);
                  setQuery('');
                }}
              >
                <span className="category-name">{item.name}</span>
                <span className="category-count">{item.docCount}</span>
                <span className={`category-policy policy-${item.policy}`}>
                  {POLICY_LABEL[item.policy]}
                </span>
              </button>
            );
          })}
          <p className="category-note">
            99-* 目录在程序层拒绝访问，不显示条目；04-推广 与 90-历史归档 只登记数量。
          </p>
        </aside>

        <section className="archive-list">
          <div className="search-box">
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="检索已索引档案（关键词）"
              aria-label="检索档案"
            />
            {searching && <span className="search-status">检索中…</span>}
          </div>

          {isSearching ? (
            <div
              className="list-body"
              data-search-state={searchDone ? 'done' : 'searching'}
              data-query={trimmedQuery}
            >
              <div className="list-head">
                <span>{searchDone ? `${hits.length} 条结果` : '检索中…'}</span>
                <button type="button" className="link-button" onClick={() => setQuery('')}>
                  清除
                </button>
              </div>
              {!searchDone ? (
                <p className="loading">正在本地索引中匹配…</p>
              ) : hits.length === 0 ? (
                <EmptyState
                  title="没有命中"
                  detail="检索只覆盖已索引的 Markdown；仅登记目录与禁止访问目录不在检索范围。"
                />
              ) : (
                <ul className="hit-list" data-query={query.trim()}>
                  {hits.map((hit) => (
                    <li key={hit.relPath}>
                      <button
                        type="button"
                        className={`hit-row ${doc?.relPath === hit.relPath ? 'active' : ''}`}
                        onClick={() => openDoc(hit.relPath)}
                      >
                        <span className="hit-title">{hit.title}</span>
                        <PathLine relPath={hit.relPath} />
                        <span className="hit-snippet">{hit.snippet}</span>
                        <span className="hit-meta">
                          {CATEGORY_LABEL[hit.category]}
                          {hit.projectName ? ` · ${hit.projectName}` : ''} · 得分 {hit.score}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : policy !== 'indexed' ? (
            <div className="list-body">
              <EmptyState
                title={policy === 'blocked' ? '程序拒绝访问该目录' : '该目录仅登记，不读取正文'}
                detail={
                  policy === 'blocked'
                    ? `${categoryInfo?.roots.join(' / ')} 属于敏感原始资料，未索引、未读取。`
                    : `${categoryInfo?.roots.join(' / ')} 只登记文件数量；如需读取，需用户明确授权后另行处理。`
                }
              />
            </div>
          ) : (
            <div className="list-body">
              <div className="list-head">
                <span>
                  {categoryInfo?.name} · {docs.length} 篇
                </span>
                {listLoading && <span className="search-status">读取中…</span>}
              </div>
              {docs.length === 0 ? (
                <EmptyState title="该分类暂无已索引文件" detail={categoryInfo?.note ?? ''} />
              ) : (
                <ul className="doc-index">
                  {docs.map((item) => (
                    <li key={item.relPath}>
                      <button
                        type="button"
                        className={`doc-index-row ${doc?.relPath === item.relPath ? 'active' : ''}`}
                        onClick={() => openDoc(item.relPath)}
                      >
                        <span className="doc-index-title">{item.title}</span>
                        <PathLine relPath={item.relPath} />
                        <span className="doc-index-meta">
                          {formatDateTime(item.modifiedAt)} · {item.lineCount} 行
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>

        <section className="archive-doc">
          {docLoading && <p className="loading">正在读取原文…</p>}
          {!docLoading && !doc && (
            <EmptyState
              title="选择左侧文件查看原文"
              detail="正文按 Markdown 只读渲染；HTML 与脚本不会执行，外部链接不会自动打开。"
            />
          )}
          {doc && !docLoading && (
            <MarkdownView doc={doc} onOpenWiki={resolveAndOpen} onOpenRelative={resolveAndOpen} />
          )}
        </section>
      </div>
    </div>
  );
}
