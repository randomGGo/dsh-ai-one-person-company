import React, { useEffect, useRef, useState } from 'react';
import { DownloadImportedSource, ImportedDocumentText, sourceLocationLabel } from './ImportedDocumentText.jsx';

const ocrErrors = {
  'import-owner-required': '只有工作台 Owner 可以修改本机 OCR 配置。',
  'import-ocr-language-data-invalid': '所选目录缺少匹配的简体中文 OCR 数据，配置未保存。',
  'import-ocr-settings-busy': '本机资料正在预览或保存，请完成后再修改 OCR 配置。',
  'import-ocr-settings-invalid': 'OCR 配置无效，请检查识别语言和模型目录。',
};

function importExtractionLabel(kind) {
  return ({ 'pdf-text': '文字提取', 'pdf-page-ocr': '整页 OCR', 'pdf-text-and-page-ocr': '文字＋整页 OCR', 'image-ocr': '图片 OCR', docx: 'DOCX 文字提取', 'plain-text': '纯文字提取' })[kind] ?? kind;
}

export function LocalDocumentLibraryPanel({ adapter, onDraftDirtyChange }) {
  const [importLibrary, setImportLibrary] = useState(null);
  const [importedDocuments, setImportedDocuments] = useState([]);
  const [importPreview, setImportPreview] = useState(null);
  const [importedDocument, setImportedDocument] = useState(null);
  const [importSearch, setImportSearch] = useState('');
  const [importMessage, setImportMessage] = useState('');
  const [importError, setImportError] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importPreviewRunning, setImportPreviewRunning] = useState(false);
  const [importCancelling, setImportCancelling] = useState(false);
  const [importOperationId, setImportOperationId] = useState(null);
  const [pdfOcrMode, setPdfOcrMode] = useState('auto');
  const [ocrLanguageDraft, setOcrLanguageDraft] = useState('eng');
  const [tessdataDirDraft, setTessdataDirDraft] = useState('');
  const [loadedAdapter, setLoadedAdapter] = useState(null);
  const importOperationRef = useRef(null);
  const importGenerationRef = useRef(0);

  useEffect(() => {
    setImportBusy(false);
    setImportPreview(null);
    setImportedDocument(null);
    setImportSearch('');
    setImportMessage('');
    setImportPreviewRunning(false);
    setImportCancelling(false);
    setImportOperationId(null);
    return () => {
      importGenerationRef.current++;
      const operationId = importOperationRef.current;
      importOperationRef.current = null;
      if (operationId && typeof adapter.cancelImportedDocumentPreview === 'function') {
        void Promise.resolve(adapter.cancelImportedDocumentPreview(operationId)).catch(() => {});
      }
    };
  }, [adapter]);
  useEffect(() => { onDraftDirtyChange(importBusy || Boolean(importPreview)); }, [importBusy, importPreview, onDraftDirtyChange]);
  useEffect(() => () => onDraftDirtyChange(false), [onDraftDirtyChange]);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const [configuration, listing] = await Promise.allSettled([
        Promise.resolve().then(() => adapter.getImportedDocumentLibrary()),
        Promise.resolve().then(() => adapter.listImportedDocuments()),
      ]);
      if (!active) return;
      const library = configuration.status === 'fulfilled' ? configuration.value : null;
      setImportLibrary(library);
      setOcrLanguageDraft(library?.ocrLanguage ?? 'eng');
      setTessdataDirDraft(library?.tessdataDir ?? '');
      setImportedDocuments(listing.status === 'fulfilled' ? listing.value : []);
      const failure = configuration.status === 'rejected' ? configuration : listing;
      setImportError(failure.status === 'rejected' ? failure.reason?.message ?? '本机资料库暂不可用。' : '');
      setLoadedAdapter(adapter);
    };
    void load();
    return () => { active = false; };
  }, [adapter]);

  const previewImportFile = async (file) => {
    if (!file || importBusy) return;
    const generation = ++importGenerationRef.current;
    const isPdf = file.name.toLowerCase().endsWith('.pdf');
    const operationId = crypto.randomUUID();
    importOperationRef.current = operationId;
    setImportOperationId(operationId);
    setImportPreviewRunning(false);
    setImportCancelling(false);
    setImportBusy(true);
    setImportError('');
    setImportMessage('');
    setImportPreview(null);
    setImportedDocument(null);
    try {
      if (file.size <= 0 || file.size > 15 * 1024 * 1024) throw new Error('import-size-not-allowed');
      const selectedSize = file.size;
      const selectedModifiedAt = file.lastModified;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (generation !== importGenerationRef.current) throw new Error('import-preview-cancelled');
      if (bytes.length !== selectedSize || file.size !== selectedSize || file.lastModified !== selectedModifiedAt) throw new Error('import-source-changed');
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      const pendingPreview = adapter.previewImportedDocument({ name: file.name, lastModified: selectedModifiedAt, base64: btoa(binary), operationId, ...(isPdf ? { pdfOcrMode } : {}) });
      setImportPreviewRunning(true);
      const result = await pendingPreview;
      if (generation === importGenerationRef.current) setImportPreview(result);
    } catch (cause) {
      const messages = {
        'import-size-not-allowed': '文件为空或超过 15 MB。',
        'import-source-changed': '选择后文件大小或修改时间变化，请重新选择并预览。',
        'import-type-not-supported': '仅支持 DOCX、PDF、TXT、PNG 和 JPEG。',
        'import-file-signature-invalid': '文件扩展名与实际格式不符。',
        'import-compression-limit-exceeded': '文件压缩或解压体积超出安全限制。',
        'import-pdf-no-searchable-text': '此 PDF 没有可提取文字；如需识别页面画面，请选择“全部页面 OCR”再预览。',
        'import-pdf-renderer-unavailable': '当前 Python 环境没有 pypdfium2 页面渲染器，无法安全预览需要 OCR 的 PDF 页面。',
        'import-pdf-renderer-version-unsupported': '当前 pypdfium2 版本未通过兼容检查，无法安全渲染 PDF 页面。',
        'import-pdf-renderer-page-mismatch': 'PDF 页面渲染器与文本解析器读到的页数不一致，已停止处理。',
        'import-pdf-ocr-page-limit-exceeded': '需要 OCR 的页面超过 20 页上限，请拆分文件后重试。',
        'import-pdf-ocr-page-pixels-exceeded': '页面尺寸超过整页 OCR 的像素上限，已停止处理。',
        'import-pdf-ocr-total-pixels-exceeded': '整份文件的 OCR 总像素超过上限，已停止处理。',
        'import-pdf-image-dimensions-invalid': 'PDF 图片声明尺寸与实际图像不一致，已停止渲染。',
        'import-pdf-image-invalid': 'PDF 页面包含无法安全检查的图像数据，已停止渲染。',
        'import-pdf-image-nesting-limit-exceeded': 'PDF 图像资源嵌套超过安全限制，已停止渲染。',
        'import-ocr-temp-unavailable': '本机无法安全创建或清理 OCR 临时文件，已停止处理。',
        'import-pdf-ocr-mode-invalid': 'PDF OCR 方式无效，请重新选择后预览。',
        'import-extraction-empty': '未提取到可检索文字，此文件不能作为资料保存。',
        'import-text-limit-exceeded': '提取文字超过 512 KiB，未保存；请拆分文件后重试。',
        'import-pdf-parser-unavailable': '当前 Python 环境没有 pypdf，无法提取 PDF。',
        'import-pdf-parser-version-unsupported': '当前 pypdf 版本未通过安全预算兼容检查，无法解析 PDF。',
        'import-pdf-filter-not-supported': '当前 PDF 压缩方式暂不支持，请换一种导出文件。',
        'import-pdf-filter-invalid': 'PDF 压缩过滤器结构无效，已停止解析。',
        'import-image-parser-unavailable': '当前 Python 环境没有 Pillow，无法安全检查图片。',
        'import-ocr-unavailable': '未找到本机 Tesseract OCR。',
        'import-ocr-timeout': '本机 OCR 处理超时，任务已停止并清理临时图像。',
        'import-ocr-failed': '本机 OCR 无法识别此页面，未保存资料。',
        'import-ocr-output-limit-exceeded': 'OCR 输出超过安全上限，已停止处理。',
        'import-ocr-language-data-invalid': '配置的中文 OCR 数据缺失或指纹不匹配。',
        'import-preview-cancelled': '已取消本机预览，未保存资料。',
        'import-preview-already-running': '已有本机预览正在处理，请等待结束后重试。',
        'import-library-closed': '本机资料库正在关闭，请重新打开后重试。',
        'import-parser-timeout': '本机提取超时，请检查文件后重试。',
        'import-copy-integrity-check-failed': '本机副本与来源指纹不一致，未保存资料。',
        'import-library-source-integrity-check-failed': '已保存的本机原件副本与指纹不符，读取已停止。',
        'import-library-path-not-trusted': '本机资料库检测到链接或异常目录，已停止操作。',
      };
      if (generation === importGenerationRef.current) setImportError(messages[cause?.message] ?? '无法预览此文件，请确认格式有效后重试。');
    } finally {
      if (generation === importGenerationRef.current) {
        if (importOperationRef.current === operationId) importOperationRef.current = null;
        setImportOperationId(null);
        setImportPreviewRunning(false);
        setImportCancelling(false);
        setImportBusy(false);
      }
    }
  };

  const cancelImportPreview = async () => {
    const operationId = importOperationRef.current;
    if (!operationId || importCancelling || typeof adapter.cancelImportedDocumentPreview !== 'function') return;
    setImportCancelling(true);
    try {
      if (await adapter.cancelImportedDocumentPreview(operationId) === true) return;
      if (importOperationRef.current === operationId) setImportError('当前预览已结束或未接受取消，请查看处理结果。');
    } catch {
      if (importOperationRef.current === operationId) setImportError('取消请求未送达，请查看当前处理结果。');
    }
    if (importOperationRef.current === operationId) setImportCancelling(false);
  };

  const confirmImport = async () => {
    if (!importPreview || importBusy) return;
    setImportBusy(true);
    setImportError('');
    setImportMessage('');
    try {
      const result = await adapter.confirmImportedDocument(importPreview.token);
      setImportPreview(null);
      setImportMessage(`已保存 ${result.name}，副本 SHA-256 ${result.sha256.slice(0, 16)}…`);
      setImportSearch('');
      setImportedDocuments(await adapter.listImportedDocuments());
    } catch (cause) { setImportError(cause?.message === 'import-copy-integrity-check-failed' ? '副本完整性核对失败，未确认保存。' : '保存失败，请重新预览并确认。'); }
    finally { setImportBusy(false); }
  };

  const searchImports = async () => {
    if (importBusy || typeof adapter.searchImportedDocuments !== 'function') return;
    setImportBusy(true);
    setImportError('');
    try { setImportedDocuments(await adapter.searchImportedDocuments(importSearch)); }
    catch { setImportError('本机资料检索失败。'); }
    finally { setImportBusy(false); }
  };

  const saveOcrConfiguration = async (event) => {
    event.preventDefault();
    if (importBusy || importPreview || typeof adapter.configureImportedDocumentOcr !== 'function') return;
    setImportBusy(true);
    setImportError('');
    setImportMessage('');
    try {
      const library = await adapter.configureImportedDocumentOcr({ language: ocrLanguageDraft,
        tessdataDir: ocrLanguageDraft === 'chi_sim' ? tessdataDirDraft.trim() : null });
      setImportLibrary(library);
      setOcrLanguageDraft(library.ocrLanguage);
      setTessdataDirDraft(library.tessdataDir ?? '');
      setImportPreview(null);
      setImportMessage(`本机 OCR 配置已保存并读回：${library.ocrLanguage === 'chi_sim' ? '简体中文' : 'English'}。`);
    } catch (cause) {
      setImportError(cause?.message === 'import-ocr-settings-readback-failed'
        ? '配置写入后读回不一致，请重新打开后检查。'
        : ocrErrors[cause?.message] ?? '本机 OCR 配置未保存，请核对后重试。');
    }
    finally { setImportBusy(false); }
  };

  const readImport = async (item) => {
    if (importBusy) return;
    setImportBusy(true);
    setImportError('');
    try {
      const document = await adapter.readImportedDocument(item.id);
      const searchMatches = Array.isArray(item.matches) ? item.matches : item.match ? [item.match] : [];
      setImportedDocument({ ...document, searchMatches, searchMatchesTruncated: item.matchesTruncated === true });
    }
    catch (error) {
      setImportedDocument(null);
      setImportError(error?.message === 'import-library-document-integrity-check-failed'
        ? '提取文本已变化，无法使用已登记的页码或段落。请重新导入。' : '本机资料读取失败。');
    }
    finally { setImportBusy(false); }
  };

  if (loadedAdapter !== adapter) return <p className="archive-loading" role="status">正在读取本机资料库…</p>;

  return <div className="archive-import-body">
  <div className="archive-import-actions"><label>PDF识别方式 <select aria-label="PDF识别方式" value={pdfOcrMode} disabled={importBusy} onChange={(event) => setPdfOcrMode(event.target.value)}><option value="auto">自动：含图片或无文字页整页 OCR</option><option value="page-ocr">全部页面 OCR</option></select></label><label className="button archive-import-file">选择一个文件<input type="file" accept=".docx,.pdf,.txt,.png,.jpg,.jpeg" disabled={importBusy} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; void previewImportFile(file); }} /></label>{importBusy && <span role="status">{importCancelling ? '正在等待本机处理停止…' : '正在本机处理…'}</span>}{importPreviewRunning && importOperationId && <button className="button" type="button" disabled={importCancelling || typeof adapter.cancelImportedDocumentPreview !== 'function'} onClick={() => void cancelImportPreview()}>取消预览</button>}</div>
  <p className="archive-import-boundary">支持 DOCX、PDF、TXT 和扫描图片。核对预览后才保存到本机资料库；原件保留，不写入协作档案，也不会自动开放给 Agent。</p>
  {importLibrary?.ocrSettingsInvalid && <p className="archive-import-error" role="alert">本机 OCR 配置文件无效，当前沿用旧环境设置或英文默认值；重新选择并保存可修复配置。</p>}
  {importPreview && <div className="archive-import-review">
    <div className="archive-import-review-heading"><b>待确认：{importPreview.name}</b><small>请核对下方提取的文字，再确认保存。</small></div>
    <div className="archive-import-review-main">
      <div className="archive-import-review-content"><ImportedDocumentText key={importPreview.token} document={importPreview} /></div>
    <div className="archive-import-actions"><button className="button button-primary" type="button" disabled={importBusy || !importPreview.text.trim()} onClick={() => void confirmImport()}>确认保存到本机资料库</button><button className="button" type="button" disabled={importBusy} onClick={() => setImportPreview(null)}>取消</button></div>
    </div>
    <details className="archive-import-technical"><summary>查看文件来源与识别详情</summary><small>原文件修改时间：{new Date(importPreview.sourceModifiedAt).toLocaleString()} · {importPreview.size.toLocaleString()} 字节</small><small>来源内容 SHA-256：{importPreview.sha256}</small><small>提取：{importExtractionLabel(importPreview.extraction)}{importPreview.language ? ` · OCR ${importPreview.language === 'chi_sim' ? '简体中文' : 'English'}` : ''}</small></details>
  </div>}
  {importMessage && <p className="archive-import-status" role="status">{importMessage}</p>}
  {importError && <p className="archive-import-error" role="alert">{importError}</p>}
  <form className="archive-import-search" onSubmit={(event) => { event.preventDefault(); void searchImports(); }}><input aria-label="检索本机资料" value={importSearch} onChange={(event) => setImportSearch(event.target.value)} placeholder="按文件名或提取文本检索" maxLength={120} /><button className="button" type="submit" disabled={importBusy}>检索</button><button className="button" type="button" disabled={importBusy} onClick={async () => { setImportSearch(''); setImportError(''); try { setImportedDocuments(await adapter.listImportedDocuments()); } catch { setImportError('本机资料读取失败。'); } }}>显示全部</button></form>
  {importedDocuments.length > 0 && <ul className="archive-import-list">{importedDocuments.map((item) => <li key={item.id}><button type="button" onClick={() => void readImport(item)} disabled={importBusy}><b>{item.name}</b><small>{item.size.toLocaleString()} 字节 · 原文件修改 {new Date(item.sourceModifiedAt).toLocaleString()} · {importExtractionLabel(item.extraction)}</small>{item.match?.locator && <small>{sourceLocationLabel(item.match.locator)}</small>}{item.matches?.length > 1 && <small>可查看 {item.matches.length} 处命中</small>}{item.snippet && <small>{item.snippet}</small>}</button><code>{item.sha256.slice(0, 12)}</code></li>)}</ul>}
  {importedDocuments.length === 0 && <p className="archive-import-empty">本机资料库为空，或当前检索无匹配结果。</p>}
  {importedDocument && <div className="archive-import-read"><div><b>{importedDocument.name}</b><small>{importedDocument.size.toLocaleString()} 字节 · 原文件修改时间：{new Date(importedDocument.sourceModifiedAt).toLocaleString()}</small><small>来源 SHA-256：{importedDocument.sha256}</small><div className="archive-import-actions">
    {typeof adapter.readImportedDocumentSource === 'function' && <DownloadImportedSource adapter={adapter} document={importedDocument} busy={importBusy} />}
    <button className="button" type="button" onClick={() => setImportedDocument(null)}>关闭</button>
  </div></div><ImportedDocumentText key={JSON.stringify([importedDocument.id, importedDocument.documentSha256,
    importedDocument.searchMatches.map(({ start, end, documentSha256 }) => [start, end, documentSha256])])}
    document={importedDocument} matches={importedDocument.searchMatches} matchesTruncated={importedDocument.searchMatchesTruncated} /></div>}
  <details className="archive-import-technical">
    <summary>资料位置与识别设置</summary>
  {importLibrary?.path && <p className="archive-import-location">资料位置：<code>{importLibrary.path}</code></p>}
  <p className="archive-import-boundary">图片 OCR：{importLibrary?.imageOcr === 'chi_sim-configured-fingerprint-checked-on-use' ? '已配置简体中文模型，首次使用会核对模型指纹' : '当前为英文模型'}。PDF 含图或无文字页面会整页识别；遮罩或隐藏文字请改选“全部页面 OCR”。</p>
  {typeof adapter.configureImportedDocumentOcr === 'function' && <form className="archive-import-actions" onSubmit={(event) => void saveOcrConfiguration(event)}>
    <label>本机 OCR 语言 <select aria-label="本机 OCR 语言" value={ocrLanguageDraft} disabled={importBusy || Boolean(importPreview)} onChange={(event) => setOcrLanguageDraft(event.target.value)}><option value="eng">English（默认）</option><option value="chi_sim">简体中文</option></select></label>
    {ocrLanguageDraft === 'chi_sim' && <label>简体中文 tessdata 目录 <input aria-label="简体中文 tessdata 目录" type="text" value={tessdataDirDraft} maxLength={1024} disabled={importBusy || Boolean(importPreview)} onChange={(event) => setTessdataDirDraft(event.target.value)} placeholder="输入本机已有的绝对目录路径" /></label>}
    <button className="button" type="submit" disabled={importBusy || Boolean(importPreview) || (ocrLanguageDraft === 'chi_sim' && !tessdataDirDraft.trim())}>保存并核对</button>
    <small>{importLibrary?.ocrLanguageSource === 'environment' && '当前使用旧启动环境配置；保存后将改用Owner本机设置。'}</small>
  </form>}
  </details>
  </div>;
}
