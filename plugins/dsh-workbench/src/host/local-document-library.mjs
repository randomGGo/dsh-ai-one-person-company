import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openTrustedFile } from '../../../../src/main/archive/resource-access.ts';

const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_SOURCE_LOCATIONS = 1000;
const MAX_SEARCH_MATCHES_PER_DOCUMENT = 50;
const MAX_RECEIPT_BYTES = 128 * 1024;
const MAX_PREVIEWS = 4;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_PDF_OCR_PAGES = 20;
const MAX_PDF_OCR_TOTAL_PIXELS = 80 * 1000 * 1000;
const MAX_PDF_OCR_PAGE_PIXELS = 36 * 1000 * 1000;
const MAX_PDF_OCR_IMAGE_DIMENSION = 12000;
const PDF_OCR_DPI = 200;
const PDF_OCR_TIMEOUT_MS = 120_000;
const PDF_OCR_PAGE_TIMEOUT_MS = 25_000;
const PDF_OCR_CONCURRENT_PAGES = 2;
const CHI_SIM_GIT_BLOB_SHA1 = '388bac276d033d06e5ed5ba7a7ad14ae58f97dab';
const CHI_SIM_BYTES = 2_469_156;
const DOCUMENT_EXTENSIONS = new Set(['.docx', '.pdf', '.txt', '.png', '.jpg', '.jpeg']);
const PYTHON_EXTRACTOR = String.raw`import base64, hashlib, io, json, os, sys, zipfile
from pathlib import PurePosixPath
sys.stdout.reconfigure(encoding='utf-8')

MAX_SOURCE = 15 * 1024 * 1024
MAX_TEXT = 512 * 1024
request = json.loads(sys.stdin.buffer.read().decode('utf-8'))
name = request.get('name')
ext = request.get('extension')
tessdata_dir = request.get('tessdataDir')
raw = base64.b64decode(request.get('base64', ''), validate=True)
if len(raw) == 0 or len(raw) > MAX_SOURCE:
    raise ValueError('import-size-not-allowed')

def emit(text, kind, language=None, **extra):
    text = text.replace('\x00', '')
    encoded = text.encode('utf-8')
    if len(encoded) > MAX_TEXT:
        raise ValueError('import-text-limit-exceeded')
    payload = {'text': text, 'kind': kind, 'language': language}
    payload.update(extra)
    print(json.dumps(payload, ensure_ascii=False))

if ext == '.docx':
    if not raw.startswith(b'PK'):
        raise ValueError('import-file-signature-invalid')
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        entries = archive.infolist()
        if len(entries) > 1000 or sum(item.file_size for item in entries) > 32 * 1024 * 1024:
            raise ValueError('import-compression-limit-exceeded')
        for item in entries:
            parts = PurePosixPath(item.filename).parts
            if item.filename.startswith('/') or '..' in parts or '\\' in item.filename or (item.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError('import-archive-path-invalid')
            if item.file_size > 8 * 1024 * 1024 or item.file_size > max(item.compress_size, 1) * 200:
                raise ValueError('import-compression-limit-exceeded')
        try:
            document = archive.read('word/document.xml')
        except KeyError:
            raise ValueError('import-document-part-missing')
    if len(document) > 8 * 1024 * 1024 or b'<!DOCTYPE' in document.upper() or b'<!ENTITY' in document.upper():
        raise ValueError('import-document-xml-invalid')
    import xml.etree.ElementTree as ET
    root = ET.fromstring(document)
    word = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
    chunks = []
    locations = []
    cursor = 0
    locator_limit_reached = False

    def blocks(container, wanted):
        stack = list(reversed(list(container)))
        while stack:
            child = stack.pop()
            if child.tag in wanted:
                yield child
            elif child.tag not in {word + 'p', word + 'tbl', word + 'tr', word + 'tc'}:
                stack.extend(reversed(list(child)))

    def paragraph_text(paragraph):
        parts = []
        for item in paragraph.iter():
            if item.tag == word + 't':
                parts.append(item.text or '')
            elif item.tag == word + 'tab':
                parts.append('\t')
            elif item.tag in {word + 'br', word + 'cr'}:
                parts.append('\n')
        return ''.join(parts)

    def cell_text(cell):
        parts = []
        for item in blocks(cell, {word + 'p', word + 'tbl'}):
            if item.tag == word + 'p':
                parts.append(paragraph_text(item))
            else:
                for row in blocks(item, {word + 'tr'}):
                    nested_cells = [cell_text(nested_cell) for nested_cell in blocks(row, {word + 'tc'})]
                    parts.append('\t'.join(nested_cells))
        return '\n'.join(parts)

    def append_chunk(chunk, locator):
        global cursor, locator_limit_reached
        chunk = chunk.replace('\x00', '')
        start = cursor + bool(chunks)
        cursor = start + len(chunk.encode('utf-16-le')) // 2
        chunks.append(chunk)
        if chunk.strip():
            if len(locations) < 1000:
                locations.append({**locator, 'start': start, 'end': cursor})
            else:
                locator_limit_reached = True

    body = root.find(word + 'body')
    paragraph_number, table_number = 0, 0
    for block in blocks(body if body is not None else root, {word + 'p', word + 'tbl'}):
        if block.tag == word + 'p':
            paragraph_number += 1
            append_chunk(paragraph_text(block), {'kind': 'docx-paragraph', 'number': paragraph_number})
        else:
            table_number += 1
            for row_number, row in enumerate(blocks(block, {word + 'tr'}), 1):
                cells = [cell_text(cell) for cell in blocks(row, {word + 'tc'})]
                append_chunk('\t'.join(cells), {'kind': 'docx-table-row', 'table': table_number, 'number': row_number})
    emit('\n'.join(chunks), 'docx', locations=locations, locationsTruncated=locator_limit_reached)
elif ext == '.pdf':
    if not raw.startswith(b'%PDF-'):
        raise ValueError('import-file-signature-invalid')
    try:
        import pypdf
        import pypdf.filters as pdf_filters
        from pypdf import PdfReader
        from pypdf.generic import ArrayObject, ContentStream, EncodedStreamObject, IndirectObject, NameObject, NullObject, StreamObject
    except ImportError:
        raise ValueError('import-pdf-parser-unavailable')
    if pypdf.__version__ != '6.7.0' or not hasattr(pdf_filters, 'ZLIB_MAX_OUTPUT_LENGTH'):
        raise ValueError('import-pdf-parser-version-unsupported')
    PDF_STREAM_OUTPUT_LIMIT = 4 * 1024 * 1024
    PDF_TOTAL_OUTPUT_LIMIT = 32 * 1024 * 1024
    pdf_budget = {'total': 0, 'streams': []}
    original_decompress = pdf_filters.decompress
    original_decode_stream_data = pdf_filters.decode_stream_data
    def bounded_decompress(data):
        if not pdf_budget['streams']:
            raise ValueError('import-pdf-decode-budget-missing')
        stream_budget = pdf_budget['streams'][-1]
        remaining = min(stream_budget['remaining'], PDF_TOTAL_OUTPUT_LIMIT - pdf_budget['total'])
        if remaining <= 0:
            raise ValueError('import-compression-limit-exceeded')
        previous_limit = pdf_filters.ZLIB_MAX_OUTPUT_LENGTH
        pdf_filters.ZLIB_MAX_OUTPUT_LENGTH = remaining
        try:
            decoded = original_decompress(data)
        except pdf_filters.LimitReachedError:
            raise ValueError('import-compression-limit-exceeded')
        finally:
            pdf_filters.ZLIB_MAX_OUTPUT_LENGTH = previous_limit
        if len(decoded) > stream_budget['remaining'] or len(decoded) > PDF_TOTAL_OUTPUT_LIMIT - pdf_budget['total']:
            raise ValueError('import-compression-limit-exceeded')
        stream_budget['remaining'] -= len(decoded)
        pdf_budget['total'] += len(decoded)
        return decoded
    def resolve_pdf_object(value):
        for _ in range(16):
            if isinstance(value, IndirectObject):
                value = value.get_object()
            else:
                return value
        raise ValueError('import-pdf-filter-invalid')
    def inherited_resources(page):
        current = page
        seen_parents = set()
        for _ in range(16):
            if '/Resources' in current:
                return current.get('/Resources')
            parent = resolve_pdf_object(current.get('/Parent'))
            if not hasattr(parent, 'get') or id(parent) in seen_parents:
                return None
            seen_parents.add(id(parent))
            current = parent
        raise ValueError('import-pdf-image-nesting-limit-exceeded')

    seen_images = set()
    form_images = {}
    active_forms = set()
    image_pixel_budget = {'total': 0}
    inline_key_map = {'/W': '/Width', '/H': '/Height', '/F': '/Filter', '/DP': '/DecodeParms', '/CS': '/ColorSpace', '/BPC': '/BitsPerComponent', '/D': '/Decode', '/I': '/Interpolate', '/IM': '/ImageMask'}
    def image_identity(image, inline_key=None):
        reference = getattr(image, 'indirect_reference', None)
        if reference is not None:
            return ('ref', reference.idnum, reference.generation)
        return inline_key if inline_key is not None else ('direct', id(image))
    def preflight_image(image, inline_key=None):
        image = resolve_pdf_object(image)
        identity = image_identity(image, inline_key)
        if identity in seen_images:
            return
        width = resolve_pdf_object(image.get('/Width'))
        height = resolve_pdf_object(image.get('/Height'))
        if isinstance(width, bool) or isinstance(height, bool) or not isinstance(width, int) or not isinstance(height, int) or width < 1 or height < 1:
            raise ValueError('import-pdf-image-dimensions-invalid')
        pixels = width * height
        if width > max_ocr_image_dimension or height > max_ocr_image_dimension or pixels > max_ocr_page_pixels:
            raise ValueError('import-pdf-ocr-page-pixels-exceeded')
        if image_pixel_budget['total'] + pixels > max_ocr_pixels:
            raise ValueError('import-pdf-ocr-total-pixels-exceeded')
        filters = resolve_pdf_object(image.get('/Filter'))
        if isinstance(filters, NullObject):
            filters = None
        if isinstance(filters, ArrayObject):
            filter_names = [str(resolve_pdf_object(item)) for item in filters]
        else:
            filter_names = [] if filters is None else [str(filters)]
        if len(filter_names) > 1 or filter_names and filter_names[0] not in ('/FlateDecode', '/Fl', '/DCTDecode', '/DCT'):
            raise ValueError('import-pdf-filter-not-supported')
        before_total = pdf_budget['total']
        data = image.get_data()
        if len(data) > PDF_STREAM_OUTPUT_LIMIT:
            raise ValueError('import-compression-limit-exceeded')
        if not filter_names:
            if pdf_budget['total'] + len(data) > PDF_TOTAL_OUTPUT_LIMIT:
                raise ValueError('import-compression-limit-exceeded')
            pdf_budget['total'] += len(data)
        elif pdf_budget['total'] - before_total > PDF_TOTAL_OUTPUT_LIMIT:
            raise ValueError('import-compression-limit-exceeded')
        if filter_names and filter_names[0] in ('/DCTDecode', '/DCT'):
            try:
                import warnings
                from PIL import Image
                with warnings.catch_warnings():
                    warnings.simplefilter('error', Image.DecompressionBombWarning)
                    with Image.open(io.BytesIO(data), formats=('JPEG',)) as jpeg:
                        if jpeg.size != (width, height):
                            raise ValueError('import-pdf-image-dimensions-invalid')
                        jpeg.verify()
            except ImportError:
                raise ValueError('import-image-parser-unavailable')
            except ValueError:
                raise
            except Exception:
                raise ValueError('import-pdf-image-invalid')
        image_pixel_budget['total'] += pixels
        seen_images.add(identity)
        for key in ('/SMask', '/Mask'):
            mask = resolve_pdf_object(image.get(key))
            if isinstance(mask, StreamObject) and str(resolve_pdf_object(mask.get('/Subtype'))) == '/Image':
                preflight_image(mask)
    def inspect_content_images(stream, page_number, inline_counter):
        if stream is None or isinstance(stream, NullObject):
            return False
        found = False
        content = ContentStream(stream, reader)
        for parameters, operator in content.operations:
            if operator != b'INLINE IMAGE':
                continue
            found = True
            settings = parameters['settings']
            normalized = {'__streamdata__': parameters['data'], '/Length': len(parameters['data'])}
            for key, value in settings.items():
                normalized[inline_key_map.get(str(key), str(key))] = value
            inline = EncodedStreamObject.initialize_from_dictionary(normalized)
            preflight_image(inline, ('inline', page_number, inline_counter[0]))
            inline_counter[0] += 1
        return found
    def inspect_form_stream(form, page_number, page_resources, depth, inline_counter):
        if depth > 15:
            raise ValueError('import-pdf-image-nesting-limit-exceeded')
        form_id = image_identity(form)
        if form_id in form_images:
            return form_images[form_id]
        if form_id in active_forms:
            return False
        active_forms.add(form_id)
        contains_images = inspect_content_images(form, page_number, inline_counter)
        form_resources = form.get('/Resources') or page_resources
        contains_images = inspect_resources(form_resources, page_number, depth + 1, inline_counter) or contains_images
        active_forms.remove(form_id)
        form_images[form_id] = contains_images
        return contains_images
    def inspect_resources(resources, page_number, depth=0, inline_counter=None):
        if depth > 15:
            raise ValueError('import-pdf-image-nesting-limit-exceeded')
        if inline_counter is None:
            inline_counter = [0]
        resources = resolve_pdf_object(resources)
        if not hasattr(resources, 'get'):
            return False
        xobjects = resolve_pdf_object(resources.get('/XObject'))
        if not hasattr(xobjects, 'items'):
            return False
        found = False
        for _name, reference in xobjects.items():
            item = resolve_pdf_object(reference)
            if not isinstance(item, StreamObject):
                continue
            subtype = str(resolve_pdf_object(item.get('/Subtype')))
            if subtype == '/Image':
                found = True
                preflight_image(item)
            elif subtype == '/Form':
                found = inspect_form_stream(item, page_number, resources, depth, inline_counter) or found
        patterns = resolve_pdf_object(resources.get('/Pattern'))
        if hasattr(patterns, 'values'):
            for pattern in patterns.values():
                pattern = resolve_pdf_object(pattern)
                if isinstance(pattern, StreamObject) and resolve_pdf_object(pattern.get('/PatternType')) == 1:
                    found = inspect_form_stream(pattern, page_number, resources, depth, inline_counter) or found
        states = resolve_pdf_object(resources.get('/ExtGState'))
        if hasattr(states, 'values'):
            for state in states.values():
                state = resolve_pdf_object(state)
                soft_mask = resolve_pdf_object(state.get('/SMask')) if hasattr(state, 'get') else None
                if hasattr(soft_mask, 'get'):
                    group = resolve_pdf_object(soft_mask.get('/G'))
                    if isinstance(group, StreamObject):
                        found = inspect_form_stream(group, page_number, resources, depth, inline_counter) or found
        return found
    def inspect_appearance(value, page_number, page_resources, depth, inline_counter, visited):
        if depth > 15:
            raise ValueError('import-pdf-image-nesting-limit-exceeded')
        value = resolve_pdf_object(value)
        if isinstance(value, StreamObject):
            subtype = str(resolve_pdf_object(value.get('/Subtype')))
            if subtype == '/Image':
                preflight_image(value)
                return True
            if subtype == '/Form':
                return inspect_form_stream(value, page_number, page_resources, depth + 1, inline_counter)
            return False
        identity = id(value)
        if identity in visited:
            return False
        visited.add(identity)
        if hasattr(value, 'items'):
            values = value.values()
        elif isinstance(value, (ArrayObject, list, tuple)):
            values = value
        else:
            return False
        found = False
        for child in values:
            found = inspect_appearance(child, page_number, page_resources, depth + 1, inline_counter, visited) or found
        return found
    def bounded_decode_stream_data(stream):
        filters = resolve_pdf_object(stream.get('/Filter'))
        if filters is None:
            return original_decode_stream_data(stream)
        if isinstance(filters, ArrayObject):
            filter_names = [resolve_pdf_object(item) for item in filters]
        else:
            filter_names = [filters]
        if not filter_names:
            return original_decode_stream_data(stream)
        if len(filter_names) != 1 or not isinstance(filter_names[0], NameObject):
            raise ValueError('import-pdf-filter-not-supported')
        filter_name = str(filter_names[0])
        if filter_name not in ('/FlateDecode', '/Fl', '/DCTDecode', '/DCT'):
            raise ValueError('import-pdf-filter-not-supported')
        stream_budget = {'remaining': PDF_STREAM_OUTPUT_LIMIT}
        pdf_budget['streams'].append(stream_budget)
        try:
            decoded = original_decode_stream_data(stream)
            if filter_name in ('/DCTDecode', '/DCT'):
                if len(decoded) > stream_budget['remaining'] or len(decoded) > PDF_TOTAL_OUTPUT_LIMIT - pdf_budget['total']:
                    raise ValueError('import-compression-limit-exceeded')
                pdf_budget['total'] += len(decoded)
            return decoded
        finally:
            pdf_budget['streams'].pop()
    pdf_filters.decompress = bounded_decompress
    pdf_filters.decode_stream_data = bounded_decode_stream_data
    reader = PdfReader(io.BytesIO(raw), strict=True)
    if reader.is_encrypted or len(reader.pages) > 200:
        raise ValueError('import-pdf-not-supported')
    mode = request.get('pdfOcrMode', 'auto')
    if mode not in ('auto', 'page-ocr'):
        raise ValueError('import-pdf-ocr-mode-invalid')
    limits = request.get('ocrLimits', {})
    max_ocr_pages = limits.get('pages')
    max_ocr_pixels = limits.get('pixels')
    max_ocr_page_pixels = limits.get('pagePixels')
    max_ocr_image_dimension = limits.get('imageDimension')
    render_dpi = limits.get('dpi')
    if not all(isinstance(value, int) and value > 0 for value in (max_ocr_pages, max_ocr_pixels, max_ocr_page_pixels, max_ocr_image_dimension, render_dpi)):
        raise ValueError('import-pdf-ocr-mode-invalid')
    chunks = []
    ocr_pages = []
    total = 0
    for page_number, page in enumerate(reader.pages, start=1):
        page_inline_counter = [0]
        page_resources = inherited_resources(page)
        has_inline_images = inspect_content_images(page.get_contents(), page_number, page_inline_counter)
        has_xobject_images = inspect_resources(page_resources, page_number, inline_counter=page_inline_counter)
        annotations = resolve_pdf_object(page.get('/Annots'))
        has_page_annotations = bool(annotations) and not isinstance(annotations, NullObject)
        has_annotation_images = False
        annotation_entries = [] if annotations is None or isinstance(annotations, NullObject) else annotations
        for annotation_ref in annotation_entries:
            annotation = resolve_pdf_object(annotation_ref)
            if hasattr(annotation, 'get'):
                has_annotation_images = inspect_appearance(resolve_pdf_object(annotation.get('/AP')), page_number,
                    page_resources, 0, page_inline_counter, set()) or has_annotation_images
        has_images = has_inline_images or has_xobject_images or has_annotation_images
        has_page_content = page.get('/Contents') is not None
        needs_ocr = mode == 'page-ocr' or has_images or has_page_annotations
        chunk = '' if needs_ocr else (page.extract_text() or '')
        needs_ocr = needs_ocr or (has_page_content and not chunk.strip())
        if needs_ocr:
            chunks.append(None)
            ocr_pages.append(page_number)
        else:
            total += len(chunk.encode('utf-8'))
            if total > MAX_TEXT:
                raise ValueError('import-text-limit-exceeded')
            chunks.append(chunk)
    if not ocr_pages:
        text = '\n\n'.join(chunks)
        if not text.strip():
            raise ValueError('import-pdf-no-searchable-text')
        emit('', 'pdf-text', textPages=chunks)
    else:
        if len(ocr_pages) > max_ocr_pages:
            raise ValueError('import-pdf-ocr-page-limit-exceeded')
        output_dir = request.get('ocrDirectory')
        if not isinstance(output_dir, str) or not os.path.isabs(output_dir):
            raise ValueError('import-ocr-temp-unavailable')
        try:
            import pypdfium2 as pdfium
        except ImportError:
            raise ValueError('import-pdf-renderer-unavailable')
        import importlib.metadata
        if importlib.metadata.version('pypdfium2') != '5.6.0':
            raise ValueError('import-pdf-renderer-version-unsupported')
        if os.path.lexists(output_dir) and not os.path.isdir(output_dir):
            raise ValueError('import-ocr-temp-unavailable')
        os.makedirs(output_dir, exist_ok=True)
        pdfium_document = pdfium.PdfDocument(raw)
        if len(pdfium_document) != len(reader.pages):
            pdfium_document.close()
            raise ValueError('import-pdf-renderer-page-mismatch')
        render_budget = {'total_pixels': image_pixel_budget['total']}
        try:
            for page_number in ocr_pages:
                page = pdfium_document[page_number - 1]
                def bounded_bitmap(width, height, format, rev_byteorder=False):
                    if width < 1 or height < 1 or width > 12000 or height > 12000 or width * height > 36_000_000:
                        raise ValueError('import-pdf-ocr-page-pixels-exceeded')
                    next_total = render_budget['total_pixels'] + width * height
                    if next_total > max_ocr_pixels:
                        raise ValueError('import-pdf-ocr-total-pixels-exceeded')
                    render_budget['total_pixels'] = next_total
                    return pdfium.PdfBitmap.new_native(width, height, format, rev_byteorder=rev_byteorder)
                image_path = os.path.join(output_dir, f'page-{page_number}.png')
                try:
                    bitmap = page.render(scale=render_dpi / 72, grayscale=True, rev_byteorder=True, limit_image_cache=True, bitmap_maker=bounded_bitmap)
                    try:
                        image = bitmap.to_pil()
                        try:
                            image.save(image_path, format='PNG')
                        finally:
                            image.close()
                    finally:
                        bitmap.close()
                finally:
                    page.close()
        finally:
            pdfium_document.close()
        language = 'eng'
        if tessdata_dir:
            model_path = os.path.join(tessdata_dir, 'chi_sim.traineddata')
            try:
                model = open(model_path, 'rb').read()
            except OSError:
                raise ValueError('import-ocr-language-data-invalid')
            blob_hash = hashlib.sha1(b'blob ' + str(len(model)).encode('ascii') + b'\0' + model).hexdigest()
            if blob_hash != '388bac276d033d06e5ed5ba7a7ad14ae58f97dab':
                raise ValueError('import-ocr-language-data-invalid')
            language = 'chi_sim'
        emit('', 'pdf-page-ocr', language, ocrPages=ocr_pages, textPages=chunks)
elif ext == '.txt':
    if b'\x00' in raw:
        raise ValueError('import-text-not-plain')
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeDecodeError:
        text = raw.decode('utf-16')
    emit(text, 'plain-text')
elif ext in ('.png', '.jpg', '.jpeg'):
    try:
        from PIL import Image, UnidentifiedImageError
    except ImportError:
        raise ValueError('import-image-parser-unavailable')
    Image.MAX_IMAGE_PIXELS = 36_000_000
    try:
        image = Image.open(io.BytesIO(raw))
        if image.format not in ('PNG', 'JPEG') or image.width > 12000 or image.height > 12000 or image.width * image.height > 36_000_000:
            raise ValueError('import-image-format-not-supported')
        image.verify()
        image = Image.open(io.BytesIO(raw)).convert('RGB')
        normalized = io.BytesIO()
        image.save(normalized, format='PNG')
    except (UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise ValueError('import-image-not-supported')
    tessdata_dir = request.get('tessdataDir')
    language = 'eng'
    if tessdata_dir:
        import os
        model_path = os.path.join(tessdata_dir, 'chi_sim.traineddata')
        try:
            model = open(model_path, 'rb').read()
        except OSError:
            raise ValueError('import-ocr-language-data-invalid')
        blob_hash = hashlib.sha1(b'blob ' + str(len(model)).encode('ascii') + b'\0' + model).hexdigest()
        if blob_hash != '388bac276d033d06e5ed5ba7a7ad14ae58f97dab':
            raise ValueError('import-ocr-language-data-invalid')
        language = 'chi_sim'
    output_dir = request.get('ocrDirectory')
    if not isinstance(output_dir, str) or not os.path.isabs(output_dir):
        raise ValueError('import-ocr-temp-unavailable')
    if os.path.lexists(output_dir) and not os.path.isdir(output_dir):
        raise ValueError('import-ocr-temp-unavailable')
    os.makedirs(output_dir, exist_ok=True)
    with open(os.path.join(output_dir, 'image.png'), 'xb') as image_file:
        image_file.write(normalized.getvalue())
    emit('', 'image-ocr', language, ocrImage=True)
else:
    raise ValueError('import-type-not-supported')`;

function sha256(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
function safeName(value) {
  if (typeof value !== 'string' || value.length > 240 || path.basename(value) !== value || /[\\/\x00-\x1f]/.test(value)) throw new Error('import-name-invalid');
  return value;
}

function runProcess(command, args, input, { timeoutMs = 30000, maxOutput = 1024 * 1024, signal, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('import-preview-cancelled'));
    const child = spawnProcess(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let settled = false;
    let forcedError = null;
    let spawnError = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value);
    };
    const terminate = (error) => {
      if (forcedError) return;
      forcedError = error;
      if (child.pid === undefined) finish(error);
      else child.kill();
    };
    const onAbort = () => terminate(new Error('import-preview-cancelled'));
    const timer = setTimeout(() => terminate(new Error('import-parser-timeout')), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => {
      if (forcedError) return;
      const remaining = maxOutput - stdout.length;
      if (chunk.length > remaining) {
        if (remaining > 0) stdout = Buffer.concat([stdout, chunk.subarray(0, remaining)]);
        terminate(new Error('import-parser-output-limit-exceeded'));
        return;
      }
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr.on('data', (chunk) => { if (stderr.length < 8192) stderr = Buffer.concat([stderr, chunk]).subarray(0, 8192); });
    child.stdin.on('error', () => {});
    child.once('error', (error) => { spawnError = error; });
    child.once('close', (code) => {
      if (forcedError) return finish(forcedError);
      finish(null, { code, stdout, stderr, spawnError });
    });
    child.stdin.end(input);
  });
}

async function runChild(command, args, input, options = {}) {
  const result = await runProcess(command, args, input, options);
  if (result.spawnError) throw result.spawnError;
  if (result.code !== 0) throw new Error(result.stderr.toString('utf8').match(/import-[a-z0-9-]+/)?.[0] ?? 'import-parser-failed');
  try { return JSON.parse(result.stdout.toString('utf8')); }
  catch { throw new Error('import-parser-output-invalid'); }
}

async function runTesseract(imageBytes, language, tessdataDir, options) {
  const args = ['stdin', 'stdout', '-l', language];
  if (language === 'chi_sim') args.push('--tessdata-dir', tessdataDir);
  let result;
  try { result = await runProcess('tesseract', args, imageBytes, { maxOutput: MAX_TEXT_BYTES + 1, ...options }); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('import-ocr-unavailable');
    if (error.message === 'import-parser-timeout') throw new Error('import-ocr-timeout');
    if (error.message === 'import-parser-output-limit-exceeded') throw new Error('import-ocr-output-limit-exceeded');
    throw error;
  }
  if (result.spawnError?.code === 'ENOENT') throw new Error('import-ocr-unavailable');
  if (result.code !== 0) throw new Error(result.stderr.toString('utf8').match(/import-[a-z0-9-]+/)?.[0] ?? 'import-ocr-failed');
  if (result.stdout.length > MAX_TEXT_BYTES) throw new Error('import-text-limit-exceeded');
  return result.stdout.toString('utf8').replaceAll('\0', '');
}

async function extractDocument(name, buffer, tessdataDir, { pdfOcrMode = 'auto', signal, spawnProcess = spawn, ocrPageTimeoutMs = PDF_OCR_PAGE_TIMEOUT_MS, ocrTempRoot = os.tmpdir() } = {}) {
  const extension = path.extname(name).toLowerCase();
  if (!DOCUMENT_EXTENSIONS.has(extension)) throw new Error('import-type-not-supported');
  const needsOcrDirectory = extension === '.pdf' || ['.png', '.jpg', '.jpeg'].includes(extension);
  const ocrDirectory = needsOcrDirectory ? await fs.mkdtemp(path.join(ocrTempRoot, 'dsh-document-ocr-')) : null;
  const deadline = Date.now() + PDF_OCR_TIMEOUT_MS;
  const timeRemaining = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('import-ocr-timeout');
    return remaining;
  };
  const request = JSON.stringify({ name, extension, base64: buffer.toString('base64'), tessdataDir, pdfOcrMode, ocrDirectory,
    ocrLimits: { pages: MAX_PDF_OCR_PAGES, pixels: MAX_PDF_OCR_TOTAL_PIXELS, pagePixels: MAX_PDF_OCR_PAGE_PIXELS,
      imageDimension: MAX_PDF_OCR_IMAGE_DIMENSION, dpi: PDF_OCR_DPI } });
  const input = Buffer.from(request, 'utf8');
  let result;
  try {
    if (signal?.aborted) throw new Error('import-preview-cancelled');
    const options = { timeoutMs: needsOcrDirectory ? timeRemaining() : 30000, signal, spawnProcess };
    try { result = await runChild('python', ['-c', PYTHON_EXTRACTOR], input, options); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      result = await runChild('py', ['-3', '-c', PYTHON_EXTRACTOR], input, options);
    }
    if (typeof result.text !== 'string' || typeof result.kind !== 'string') throw new Error('import-parser-output-invalid');
    if (result.ocrImage === true) {
      const image = await fs.readFile(path.join(ocrDirectory, 'image.png'));
      result.text = await runTesseract(image, result.language, tessdataDir, { timeoutMs: Math.min(ocrPageTimeoutMs, timeRemaining()), signal, spawnProcess });
    } else if (result.textPages !== undefined || result.ocrPages !== undefined) {
      const ocrPages = result.ocrPages ?? [];
      if (!Array.isArray(result.textPages) || result.textPages.length < 1 || result.textPages.length > 200
        || !Array.isArray(ocrPages) || ocrPages.length > MAX_PDF_OCR_PAGES
        || ocrPages.some((page) => !Number.isSafeInteger(page) || page < 1 || page > result.textPages.length)) {
        throw new Error('import-parser-output-invalid');
      }
      const ocrSet = new Set(ocrPages);
      if (ocrSet.size !== ocrPages.length) throw new Error('import-parser-output-invalid');
      const chunks = result.textPages.map((text, index) => {
        if (ocrSet.has(index + 1)) return null;
        if (typeof text !== 'string') throw new Error('import-parser-output-invalid');
        return text.replaceAll('\0', '');
      });
      for (let index = 0; index < ocrPages.length; index += PDF_OCR_CONCURRENT_PAGES) {
        if (signal?.aborted) throw new Error('import-preview-cancelled');
        const batch = new AbortController();
        const batchSignal = signal ? AbortSignal.any([signal, batch.signal]) : batch.signal;
        const pages = ocrPages.slice(index, index + PDF_OCR_CONCURRENT_PAGES);
        await Promise.allSettled(pages.map(async (pageNumber) => {
          try {
            const imagePath = path.join(ocrDirectory, `page-${pageNumber}.png`);
            const image = await fs.readFile(imagePath);
            chunks[pageNumber - 1] = await runTesseract(image, result.language, tessdataDir, {
              timeoutMs: Math.min(ocrPageTimeoutMs, timeRemaining()), signal: batchSignal, spawnProcess,
            });
            await fs.unlink(imagePath);
          } catch (error) {
            batch.abort(error);
            throw error;
          }
        }));
        // Drain cancelled siblings before removing their temporary images in the outer finally.
        if (batch.signal.aborted) throw batch.signal.reason;
      }
      result.text = chunks.join('\n\n');
      if (Buffer.byteLength(result.text, 'utf8') > MAX_TEXT_BYTES) throw new Error('import-text-limit-exceeded');
      let start = 0;
      result.locations = chunks.map((text, index) => {
        const number = index + 1;
        const location = { kind: 'pdf-page', number, start, end: start + text.length, method: ocrSet.has(number) ? 'ocr' : 'text' };
        start = location.end + 2;
        return location;
      });
      if (ocrSet.size) {
        result.language = configuredOcrLanguage(tessdataDir);
        result.kind = ocrSet.size === chunks.length ? 'pdf-page-ocr' : 'pdf-text-and-page-ocr';
      }
      delete result.ocrPages;
      delete result.textPages;
    }
  } finally {
    if (ocrDirectory) await fs.rm(ocrDirectory, { recursive: true, force: true });
  }
  return result;
}

function importLayout(extraction, textStart = 0) {
  if (!Array.isArray(extraction.locations)) return null;
  return { textStart, textLength: extraction.text.length, locations: extraction.locations,
    truncated: extraction.locationsTruncated === true };
}

function validateImportLayout(layout, text) {
  if (!layout || !Number.isSafeInteger(layout.textStart) || layout.textStart < 0
    || !Number.isSafeInteger(layout.textLength) || layout.textLength < 0
    || layout.textStart + layout.textLength > text.length || typeof layout.truncated !== 'boolean'
    || !Array.isArray(layout.locations) || layout.locations.length > MAX_SOURCE_LOCATIONS) throw new Error('import-library-locators-invalid');
  let priorEnd = 0;
  for (const location of layout.locations) {
    if (!location || !Number.isSafeInteger(location.number) || location.number < 1
      || !Number.isSafeInteger(location.start) || location.start < priorEnd
      || !Number.isSafeInteger(location.end) || location.end < location.start || location.end > layout.textLength
      || !['pdf-page', 'docx-paragraph', 'docx-table-row'].includes(location.kind)
      || (location.kind === 'pdf-page' && !['ocr', 'text'].includes(location.method))
      || (location.kind === 'docx-table-row' && (!Number.isSafeInteger(location.table) || location.table < 1))) {
      throw new Error('import-library-locators-invalid');
    }
    priorEnd = location.end;
  }
  return layout;
}

function configuredOcrLanguage(tessdataDir) { return tessdataDir ? 'chi_sim' : 'eng'; }

function readOcrSettings(settingsPath) {
  let descriptor;
  try {
    const before = fsSync.lstatSync(settingsPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 4096n) throw new Error();
    descriptor = fsSync.openSync(settingsPath, 'r');
    const opened = fsSync.fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw new Error();
    const buffer = Buffer.alloc(4097);
    const bytesRead = fsSync.readSync(descriptor, buffer, 0, buffer.length, 0);
    const after = fsSync.fstatSync(descriptor, { bigint: true });
    const afterPath = fsSync.lstatSync(settingsPath, { bigint: true });
    if (bytesRead > 4096 || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.dev !== before.dev || after.ino !== before.ino
      || afterPath.isSymbolicLink() || afterPath.nlink !== 1n || afterPath.dev !== before.dev || afterPath.ino !== before.ino) throw new Error();
    const value = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== 2
      || !Object.hasOwn(value, 'language') || !Object.hasOwn(value, 'tessdataDir')
      || !['eng', 'chi_sim'].includes(value.language)
      || (value.language === 'eng' ? value.tessdataDir !== null : typeof value.tessdataDir !== 'string' || !path.isAbsolute(value.tessdataDir))) throw new Error();
    return { value, invalid: false };
  } catch (error) {
    if (error.code === 'ENOENT') return { value: null, invalid: false };
    return { value: null, invalid: true };
  } finally { if (descriptor !== undefined) fsSync.closeSync(descriptor); }
}

async function ensureDirectory(pathname) {
  try { await fs.mkdir(pathname); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await fs.lstat(pathname, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('import-library-path-not-trusted');
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

async function assertSameDirectory(pathname, before) {
  const stat = await fs.lstat(pathname, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || String(stat.dev) !== before.dev || String(stat.ino) !== before.ino) throw new Error('import-library-identity-changed');
}

export function createLocalDocumentLibrary({ stateDir, isOwnerAction = () => false, now = () => new Date().toISOString(), tessdataDir = null, spawnProcess = spawn, ocrPageTimeoutMs = PDF_OCR_PAGE_TIMEOUT_MS, ocrTempRoot = os.tmpdir() } = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || typeof isOwnerAction !== 'function') throw new Error('import-library-dependencies-invalid');
  const root = path.join(stateDir, 'imported-documents');
  const settingsPath = path.join(stateDir, 'ocr-settings.json');
  const environmentTessdataDir = typeof tessdataDir === 'string' && path.isAbsolute(tessdataDir) ? tessdataDir : null;
  const loadedOcrSettings = readOcrSettings(settingsPath);
  let explicitOcrConfig = loadedOcrSettings.value;
  let ocrSettingsInvalid = loadedOcrSettings.invalid;
  const previews = new Map();
  const activePreviews = new Map();
  const activeConfirmations = new Set();
  let closing = false;
  let configuring = false;
  const activeConfigurations = new Set();
  let closePromise = null;
  const owner = () => { if (isOwnerAction() !== true) throw new Error('import-owner-required'); };
  const effectiveTessdataDir = () => explicitOcrConfig ? explicitOcrConfig.tessdataDir : environmentTessdataDir;
  const currentLanguage = () => explicitOcrConfig?.language ?? (environmentTessdataDir ? 'chi_sim' : 'eng');
  const verifyTessdataDirectory = async (directory) => {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('import-ocr-language-data-invalid');
    let canonical;
    try {
      canonical = await fs.realpath(directory);
      const directoryStat = await fs.lstat(canonical, { bigint: true });
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error();
      const modelPath = path.join(canonical, 'chi_sim.traineddata');
      const opened = await openTrustedFile(canonical, 'chi_sim.traineddata', { maxBytes: CHI_SIM_BYTES });
      let model;
      try {
        if (opened.size !== CHI_SIM_BYTES || opened.identity.nlink !== 1n) throw new Error();
        model = Buffer.alloc(CHI_SIM_BYTES);
        const { bytesRead } = await opened.handle.read(model, 0, CHI_SIM_BYTES, 0);
        const after = await opened.handle.stat({ bigint: true });
        const afterPath = await fs.lstat(modelPath, { bigint: true });
        const afterDirectory = await fs.lstat(canonical, { bigint: true });
        if (bytesRead !== CHI_SIM_BYTES || after.size !== BigInt(CHI_SIM_BYTES) || after.dev !== opened.identity.dev || after.ino !== opened.identity.ino
          || after.nlink !== 1n || afterPath.isSymbolicLink() || afterPath.dev !== opened.identity.dev || afterPath.ino !== opened.identity.ino || afterPath.nlink !== 1n
          || !afterDirectory.isDirectory() || afterDirectory.isSymbolicLink() || afterDirectory.dev !== directoryStat.dev || afterDirectory.ino !== directoryStat.ino) throw new Error();
      } finally { await opened.handle.close(); }
      const blobHash = createHash('sha1').update(`blob ${model.length}\0`).update(model).digest('hex');
      if (blobHash !== CHI_SIM_GIT_BLOB_SHA1) throw new Error();
    } catch { throw new Error('import-ocr-language-data-invalid'); }
    return canonical;
  };
  const ensureRoot = async () => ensureDirectory(root);
  const purgePreviews = () => { for (const [key, value] of previews) if (value.expiresAt <= Date.now()) previews.delete(key); };
  const safeFolder = async (id) => {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('import-document-not-found');
    const identity = await ensureRoot();
    const folder = path.join(root, id);
    const stat = await fs.lstat(folder, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('import-library-path-not-trusted');
    await assertSameDirectory(root, identity);
    return folder;
  };
  const readLibraryFile = async (relativePath, maxBytes) => {
    const rootIdentity = await ensureRoot();
    const absolute = path.join(root, ...relativePath.split('/'));
    const before = await fs.lstat(absolute, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || Number(before.size) > maxBytes) throw new Error('import-library-file-not-trusted');
    const opened = await openTrustedFile(root, relativePath, { maxBytes });
    try {
      if (opened.identity.nlink !== 1n || opened.identity.dev !== before.dev || opened.identity.ino !== before.ino) throw new Error('import-library-file-not-trusted');
      const buffer = Buffer.alloc(opened.size);
      const { bytesRead } = await opened.handle.read(buffer, 0, opened.size, 0);
      const after = await opened.handle.stat({ bigint: true });
      const afterPath = await fs.lstat(absolute, { bigint: true });
      await assertSameDirectory(root, rootIdentity);
      if (bytesRead !== opened.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.dev !== before.dev || after.ino !== before.ino
        || afterPath.isSymbolicLink() || afterPath.dev !== before.dev || afterPath.ino !== before.ino || afterPath.nlink !== 1n) throw new Error('import-library-file-changed-during-read');
      return buffer;
    } finally { await opened.handle.close(); }
  };
  const readJson = async (pathname, limit) => {
    const relativePath = path.relative(root, pathname).split(path.sep).join('/');
    return JSON.parse((await readLibraryFile(relativePath, limit)).toString('utf8'));
  };
  const readEntry = async (id, includeSource = false) => {
    const folder = await safeFolder(id);
    const receipt = await readJson(path.join(folder, 'source.json'), MAX_RECEIPT_BYTES);
    if (!DOCUMENT_EXTENSIONS.has(receipt.extension) || typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.sha256)) throw new Error('import-library-receipt-invalid');
    const sourceBytes = await readLibraryFile(`${id}/source${receipt.extension}`, MAX_SOURCE_BYTES);
    if (sourceBytes.length !== receipt.size || sha256(sourceBytes) !== receipt.sha256) throw new Error('import-library-source-integrity-check-failed');
    const document = await readLibraryFile(`${id}/document.md`, MAX_TEXT_BYTES + 16 * 1024);
    if (receipt.documentSha256 !== undefined && sha256(document) !== receipt.documentSha256) {
      throw new Error('import-library-document-integrity-check-failed');
    }
    const text = document.toString('utf8');
    const layout = receipt.layout == null ? null : validateImportLayout(receipt.layout, text);
    if (layout && !receipt.documentSha256) throw new Error('import-library-locators-invalid');
    return { id, ...receipt, layout, text, ...(includeSource ? { sourceBytes } : {}) };
  };
  return {
    getLocation() {
      owner();
      const language = currentLanguage();
      return { path: root, searchable: true, agentAccess: 'not-granted', imageOcr: language === 'chi_sim' ? 'chi_sim-configured-fingerprint-checked-on-use' : 'eng-system-default', ocrLanguage: language,
        ocrLanguageSource: explicitOcrConfig ? 'owner' : environmentTessdataDir ? 'environment' : 'default', tessdataDir: explicitOcrConfig ? explicitOcrConfig.tessdataDir : environmentTessdataDir,
        ocrSettingsInvalid };
    },
    async configureOcr(input) {
      owner();
      if (closing) throw new Error('import-library-closed');
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2
        || !['eng', 'chi_sim'].includes(input.language) || !Object.hasOwn(input, 'tessdataDir')
        || input.language === 'eng' && input.tessdataDir !== null
        || input.language === 'chi_sim' && (typeof input.tessdataDir !== 'string' || !path.isAbsolute(input.tessdataDir))) throw new Error('import-ocr-settings-invalid');
      if (configuring || activePreviews.size || activeConfirmations.size) throw new Error('import-ocr-settings-busy');
      configuring = true;
      let finishConfiguration;
      const configurationDone = new Promise((resolve) => { finishConfiguration = resolve; });
      activeConfigurations.add(configurationDone);
      try {
        const next = { language: input.language, tessdataDir: input.language === 'chi_sim' ? await verifyTessdataDirectory(input.tessdataDir) : null };
        const temporary = `${settingsPath}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(temporary, JSON.stringify(next), { flag: 'wx', encoding: 'utf8', mode: 0o600 });
          await fs.rename(temporary, settingsPath);
          const readback = readOcrSettings(settingsPath);
          if (readback.invalid || readback.value?.language !== next.language || readback.value?.tessdataDir !== next.tessdataDir) throw new Error('import-ocr-settings-readback-failed');
          explicitOcrConfig = readback.value;
          ocrSettingsInvalid = false;
          previews.clear();
          return this.getLocation();
        } catch (error) {
          await fs.unlink(temporary).catch(() => {});
          throw error;
        }
      } finally { configuring = false; activeConfigurations.delete(configurationDone); finishConfiguration(); }
    },
    async preview(input) {
      owner();
      if (closing) throw new Error('import-library-closed');
      if (configuring) throw new Error('import-ocr-settings-busy');
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['base64', 'lastModified', 'name', 'operationId', 'pdfOcrMode'].includes(key))
        || !['base64', 'lastModified', 'name'].every((key) => Object.hasOwn(input, key))) throw new Error('import-request-invalid');
      const operationId = input.operationId ?? randomUUID();
      if (typeof operationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(operationId)
        || activePreviews.has(operationId)) throw new Error('import-preview-operation-invalid');
      if (activePreviews.size > 0) throw new Error('import-preview-already-running');
      const operation = { controller: new AbortController(), done: null };
      let finishOperation;
      operation.done = new Promise((resolve) => { finishOperation = resolve; });
      activePreviews.set(operationId, operation);
      try {
        const name = safeName(input.name);
        if (!Number.isSafeInteger(input.lastModified) || input.lastModified < 0) throw new Error('import-request-invalid');
        const modifiedDate = new Date(input.lastModified);
        if (!Number.isFinite(modifiedDate.getTime())) throw new Error('import-request-invalid');
        const extension = path.extname(name).toLowerCase();
        if (!DOCUMENT_EXTENSIONS.has(extension)) throw new Error('import-type-not-supported');
        if (input.pdfOcrMode !== undefined && (extension !== '.pdf' || !['auto', 'page-ocr'].includes(input.pdfOcrMode))) throw new Error('import-pdf-ocr-mode-invalid');
        if (typeof input.base64 !== 'string' || input.base64.length > Math.ceil(MAX_SOURCE_BYTES * 4 / 3) + 8 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.base64)) throw new Error('import-size-not-allowed');
        const buffer = Buffer.from(input.base64, 'base64');
        if (!buffer.length || buffer.length > MAX_SOURCE_BYTES) throw new Error('import-size-not-allowed');
        const extracted = await extractDocument(name, buffer, effectiveTessdataDir(), {
          pdfOcrMode: input.pdfOcrMode ?? 'auto', signal: operation.controller.signal, spawnProcess, ocrPageTimeoutMs, ocrTempRoot,
        });
        if (operation.controller.signal.aborted) throw new Error('import-preview-cancelled');
        if (!extracted.text.trim()) throw new Error('import-extraction-empty');
        const digest = sha256(buffer);
        purgePreviews();
        if (previews.size >= MAX_PREVIEWS) throw new Error('import-preview-limit-reached');
        const token = randomUUID();
        const rawLayout = importLayout(extracted);
        const layout = rawLayout && validateImportLayout(rawLayout, extracted.text);
        previews.set(token, { name, extension, buffer, sourceModifiedAt: modifiedDate.toISOString(), text: extracted.text, kind: extracted.kind, language: extracted.language ?? null, digest, layout, expiresAt: Date.now() + PREVIEW_TTL_MS });
        return { token, name, size: buffer.length, sourceModifiedAt: modifiedDate.toISOString(), sha256: digest, extraction: extracted.kind, language: extracted.language ?? null, text: extracted.text, layout, expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString() };
      } catch (error) {
        if (operation.controller.signal.aborted) throw new Error('import-preview-cancelled');
        throw error;
      } finally {
        activePreviews.delete(operationId);
        finishOperation();
      }
    },
    cancelPreview(operationId) {
      owner();
      if (typeof operationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(operationId)) throw new Error('import-preview-operation-invalid');
      const operation = activePreviews.get(operationId);
      if (!operation) return false;
      operation.controller.abort();
      return true;
    },
    async confirm(token) {
      owner();
      if (closing) throw new Error('import-library-closed');
      if (configuring) throw new Error('import-ocr-settings-busy');
      const operation = (async () => {
      if (typeof token !== 'string') throw new Error('import-preview-not-found');
      purgePreviews();
      const staged = previews.get(token);
      if (!staged) throw new Error('import-preview-not-found');
      const rootIdentity = await ensureRoot();
      const id = randomUUID();
      const temporary = path.join(root, `.${id}.tmp`);
      const target = path.join(root, id);
      await fs.mkdir(temporary);
      const tempIdentity = await ensureDirectory(temporary);
      let complete = false;
      let committed = false;
      try {
        await fs.writeFile(path.join(temporary, `source${staged.extension}`), staged.buffer, { flag: 'wx' });
        const copied = await fs.readFile(path.join(temporary, `source${staged.extension}`));
        if (sha256(copied) !== staged.digest || copied.length !== staged.buffer.length) throw new Error('import-copy-integrity-check-failed');
        const importedAt = now();
        const header = `# ${staged.name}\n\n- 原文件副本：source${staged.extension}\n- 原文件修改时间：${staged.sourceModifiedAt}\n- 来源 SHA-256：${staged.digest}\n- 导入时间：${importedAt}\n- 提取方式：${staged.kind}${staged.language ? `（${staged.language}）` : ''}\n\n## 提取文本\n\n`;
        const document = `${header}${staged.text}\n`;
        const layout = staged.layout ? { ...staged.layout, textStart: header.length } : null;
        const receipt = JSON.stringify({ name: staged.name, extension: staged.extension, size: staged.buffer.length,
          sourceModifiedAt: staged.sourceModifiedAt, sha256: staged.digest, extraction: staged.kind, language: staged.language,
          importedAt, originalPathStored: false, documentSha256: sha256(document), layout });
        if (Buffer.byteLength(receipt, 'utf8') > MAX_RECEIPT_BYTES) throw new Error('import-library-locators-invalid');
        await fs.writeFile(path.join(temporary, 'document.md'), document, { flag: 'wx', encoding: 'utf8' });
        await fs.writeFile(path.join(temporary, 'source.json'), receipt, { flag: 'wx', encoding: 'utf8' });
        await assertSameDirectory(temporary, tempIdentity);
        await assertSameDirectory(root, rootIdentity);
        await fs.rename(temporary, target);
        committed = true;
        await assertSameDirectory(root, rootIdentity);
        await assertSameDirectory(target, tempIdentity);
        const entry = await readEntry(id);
        if (entry.text !== document) throw new Error('import-readback-check-failed');
        complete = true;
        previews.delete(token);
        return { id, name: staged.name, sha256: staged.digest, relativePath: `${id}/document.md`, importedAt };
      } finally {
        if (!complete) {
          const cleanup = committed ? target : temporary;
          try {
            await assertSameDirectory(cleanup, tempIdentity);
            for (const child of [`source${staged.extension}`, 'document.md', 'source.json']) await fs.unlink(path.join(cleanup, child)).catch(() => {});
            await fs.rmdir(cleanup).catch(() => {});
          } catch { /* Keep unexpected or replaced paths untouched. */ }
        }
      }
      })();
      activeConfirmations.add(operation);
      try { return await operation; }
      finally { activeConfirmations.delete(operation); }
    },
    async list() {
      owner();
      const identity = await ensureRoot();
      const entries = [];
      for await (const item of await fs.opendir(root)) {
        if (!item.isDirectory() || !/^[0-9a-f-]{36}$/.test(item.name)) continue;
        const value = await readEntry(item.name);
        entries.push({ id: item.name, name: value.name, size: value.size, sourceModifiedAt: value.sourceModifiedAt, sha256: value.sha256, extraction: value.extraction, importedAt: value.importedAt });
      }
      await assertSameDirectory(root, identity);
      return entries.sort((a, b) => b.importedAt.localeCompare(a.importedAt));
    },
    async search(query) {
      owner();
      if (typeof query !== 'string' || query.length > 120) throw new Error('import-search-invalid');
      const needle = query.trim();
      if (!needle) return this.list();
      const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
      const rootIdentity = await ensureRoot();
      const results = [];
      for await (const item of await fs.opendir(root)) {
        if (!item.isDirectory() || !/^[0-9a-f-]{36}$/.test(item.name)) continue;
        const value = await readEntry(item.name);
        const layout = value.layout;
        const content = layout ? value.text.slice(layout.textStart, layout.textStart + layout.textLength) : value.text;
        const occurrences = content.matchAll(pattern);
        const first = occurrences.next().value;
        if (!first && value.name.search(pattern) === -1) continue;
        const locate = (occurrence) => {
          const start = occurrence.index;
          const end = start + occurrence[0].length;
          const index = layout?.locations.findIndex((part) => start >= part.start && end <= part.end) ?? -1;
          return { index, locator: layout?.locations[index] ?? null, start, end, documentSha256: value.documentSha256 };
        };
        const match = first ? locate(first) : null;
        const matches = match && value.documentSha256 ? [match] : [];
        let matchesTruncated = false;
        if (matches.length) {
          for (const occurrence of occurrences) {
            if (matches.length === MAX_SEARCH_MATCHES_PER_DOCUMENT) {
              matchesTruncated = true;
              break;
            }
            matches.push(locate(occurrence));
          }
        }
        results.push({ id: item.name, name: value.name, size: value.size, sourceModifiedAt: value.sourceModifiedAt,
          sha256: value.sha256, extraction: value.extraction, importedAt: value.importedAt,
          snippet: match ? content.slice(Math.max(match.locator?.start ?? 0, match.start - 70),
            Math.min(match.locator?.end ?? content.length, match.end + 100)).replace(/\s+/g, ' ') : value.name,
          ...(matches.length ? { match, matches, matchesTruncated } : {}) });
      }
      await assertSameDirectory(root, rootIdentity);
      return results;
    },
    async read(id) {
      owner();
      const value = await readEntry(id);
      return { id: value.id, name: value.name, size: value.size, sourceModifiedAt: value.sourceModifiedAt, sha256: value.sha256,
        extraction: value.extraction, language: value.language, importedAt: value.importedAt, text: value.text,
        layout: value.layout, documentSha256: value.documentSha256 ?? null };
    },
    async readSource({ id, sha256: expectedDigest } = {}) {
      owner();
      if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error('import-source-digest-invalid');
      const value = await readEntry(id, true);
      if (value.sha256 !== expectedDigest) throw new Error('import-library-source-integrity-check-failed');
      owner();
      return { name: safeName(value.name), base64: value.sourceBytes.toString('base64'), sha256: value.sha256 };
    },
    async close() {
      if (closePromise) return closePromise;
      closing = true;
      const operations = [...activePreviews.values()];
      for (const operation of operations) operation.controller.abort();
      closePromise = Promise.allSettled([
        ...operations.map((operation) => operation.done),
        ...activeConfirmations,
        ...activeConfigurations,
      ]).then((results) => {
        previews.clear();
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
      });
      return closePromise;
    },
  };
}
