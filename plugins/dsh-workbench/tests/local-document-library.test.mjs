import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ImportedDocumentText } from '../src/client/ImportedDocumentText.jsx';
import { createLocalDocumentLibrary } from '../src/host/local-document-library.mjs';

const FIXTURE_SCRIPT = String.raw`import base64, io, json, zipfile, zlib
from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, EncodedStreamObject, NameObject, NumberObject

fixtures = {}
xml = b'''<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Synthetic DOCX import marker &#x1F4CB;</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>SKU</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Quantity</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:br w:type="page"/><w:t>Continuation marker</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>17</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>'''
stream = io.BytesIO()
with zipfile.ZipFile(stream, 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('[Content_Types].xml', b'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
    archive.writestr('_rels/.rels', b'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')
    archive.writestr('word/document.xml', xml)
fixtures['sample.docx'] = base64.b64encode(stream.getvalue()).decode('ascii')

nested_xml = b'''<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Outer label</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Nested left</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Nested right</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:tc><w:tc><w:p><w:r><w:t>Outer value</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>'''
stream = io.BytesIO()
with zipfile.ZipFile(stream, 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('word/document.xml', nested_xml)
fixtures['nested.docx'] = base64.b64encode(stream.getvalue()).decode('ascii')

writer = PdfWriter()
page = writer.add_blank_page(width=300, height=100)
font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/Helvetica')})
resources = page[NameObject('/Resources')]
resources[NameObject('/Font')] = DictionaryObject({NameObject('/F1'): font})
content = DecodedStreamObject()
content.set_data(b'BT /F1 14 Tf 20 40 Td (Synthetic PDF import marker) Tj ET')
page[NameObject('/Contents')] = content
writer.add_blank_page(width=300, height=100)
stream = io.BytesIO(); writer.write(stream)
fixtures['sample.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

scan = Image.new('RGB', (900, 300), 'white')
scan_draw = ImageDraw.Draw(scan)
scan_font = ImageFont.truetype(r'C:\Windows\Fonts\arialbd.ttf', 64)
scan_draw.text((30, 90), 'SCAN PAGE ALPHA', font=scan_font, fill='black')
scan_pdf = io.BytesIO(); scan.save(scan_pdf, format='PDF', resolution=200)
scan_reader = PdfReader(io.BytesIO(scan_pdf.getvalue()))
writer = PdfWriter(); writer.add_page(scan_reader.pages[0])
stream = io.BytesIO(); writer.write(stream)
fixtures['scanned.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

three_scans = PdfWriter()
for _ in range(3): three_scans.add_page(scan_reader.pages[0])
stream = io.BytesIO(); three_scans.write(stream)
fixtures['three-scans.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

writer = PdfWriter(); writer.add_page(PdfReader(io.BytesIO(scan_pdf.getvalue())).pages[0])
vector = writer.add_blank_page(width=900 * 72 / 200, height=300 * 72 / 200)
font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/Helvetica')})
vector[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): font})})
content = DecodedStreamObject()
content.set_data(b'BT /F1 18 Tf 12 52 Td (TEXT PAGE BETA) Tj ET')
vector[NameObject('/Contents')] = content
writer.add_page(PdfReader(io.BytesIO(scan_pdf.getvalue())).pages[0])
page = writer.pages[2]
page[NameObject('/Rotate')] = NumberObject(90)
page.cropbox.lower_left = (0, 0)
page.cropbox.upper_right = (322, 106)
stream = io.BytesIO(); writer.write(stream)
fixtures['mixed.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

masked = scan.copy()
masked_draw = ImageDraw.Draw(masked)
masked_draw.text((30, 175), 'VISIBLE VECTOR TAG', font=scan_font, fill='black')
masked_draw.rectangle((20, 250, 780, 294), fill='black')
masked_pdf = io.BytesIO(); masked.save(masked_pdf, format='PDF', resolution=200)
overlay_writer = PdfWriter(); overlay = overlay_writer.add_blank_page(width=900 * 72 / 200, height=300 * 72 / 200)
font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/Helvetica')})
overlay[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): font})})
content = DecodedStreamObject()
content.set_data(b'q 0 0 0 0 re W n BT /F1 20 Tf 15 45 Td (MASKED_SECRET_DO_NOT_IMPORT) Tj ET Q')
overlay[NameObject('/Contents')] = content
overlay_stream = io.BytesIO(); overlay_writer.write(overlay_stream)
writer = PdfWriter(); page = writer.add_page(PdfReader(io.BytesIO(masked_pdf.getvalue())).pages[0])
page.merge_page(PdfReader(io.BytesIO(overlay_stream.getvalue())).pages[0])
stream = io.BytesIO(); writer.write(stream)
fixtures['masked-overlay.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

writer = PdfWriter()
for _ in range(21): writer.add_page(PdfReader(io.BytesIO(scan_pdf.getvalue())).pages[0])
stream = io.BytesIO(); writer.write(stream)
fixtures['ocr-page-limit.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

writer = PdfWriter()
for _ in range(5): writer.add_blank_page(width=1800, height=1800)
stream = io.BytesIO(); writer.write(stream)
fixtures['ocr-total-pixel-limit.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

writer = PdfWriter(); writer.add_blank_page(width=4500, height=100)
stream = io.BytesIO(); writer.write(stream)
fixtures['ocr-dimension-limit.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

def image_pdf(width, height, image_data, filter_name=None):
    writer = PdfWriter()
    page = writer.add_blank_page(width=300, height=300)
    image = EncodedStreamObject()
    image.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Image'),
                  NameObject('/Width'): NumberObject(width), NameObject('/Height'): NumberObject(height),
                  NameObject('/ColorSpace'): NameObject('/DeviceRGB'), NameObject('/BitsPerComponent'): NumberObject(8)})
    if filter_name:
        image[NameObject('/Filter')] = NameObject(filter_name)
    image._data = image_data
    image_ref = writer._add_object(image)
    page[NameObject('/Resources')] = DictionaryObject({NameObject('/XObject'): DictionaryObject({NameObject('/Im0'): image_ref})})
    content = DecodedStreamObject(); content.set_data(b'q 300 0 0 300 0 0 cm /Im0 Do Q')
    page[NameObject('/Contents')] = content
    stream = io.BytesIO(); writer.write(stream)
    return base64.b64encode(stream.getvalue()).decode('ascii')

fixtures['oversized-flate-image.pdf'] = image_pdf(2000, 2000, zlib.compress(b'\0' * (2000 * 2000 * 3), 9), '/FlateDecode')
fixtures['oversized-image-dimensions.pdf'] = image_pdf(12001, 1, b'\0' * (12001 * 3))
jpeg = io.BytesIO(); Image.new('RGB', (12001, 1), 'white').save(jpeg, format='JPEG')
fixtures['dct-image-dimension-mismatch.pdf'] = image_pdf(1, 1, jpeg.getvalue(), '/DCTDecode')

writer = PdfWriter(); page = writer.add_blank_page(width=300, height=100)
inline_content = DecodedStreamObject()
inline_content.set_data(b'q BI /W 12001 /H 1 /CS /RGB /BPC 8 ID ' + (b'\0' * (12001 * 3)) + b' EI Q')
page[NameObject('/Contents')] = inline_content
stream = io.BytesIO(); writer.write(stream)
fixtures['oversized-inline-image.pdf'] = base64.b64encode(stream.getvalue()).decode('ascii')

def compressed_pdf(contents, filter_name='/FlateDecode'):
    writer = PdfWriter()
    for text in contents:
        page = writer.add_blank_page(width=300, height=100)
        font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/Helvetica')})
        page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): font})})
        content = DecodedStreamObject()
        content.set_data(zlib.compress(text, 9))
        filter_ref = writer._add_object(NameObject(filter_name))
        content[NameObject('/Filter')] = filter_ref
        page[NameObject('/Contents')] = writer._add_object(content)
    stream = io.BytesIO(); writer.write(stream)
    return base64.b64encode(stream.getvalue()).decode('ascii')

fixtures['oversized-indirect.pdf'] = compressed_pdf([b'BT /F1 10 Tf (' + b'A' * 5_750_000 + b') Tj ET'])
fixtures['oversized-total.pdf'] = compressed_pdf([b'%' + b'A' * 3_800_000 + b'\n' for _ in range(9)])
fixtures['unsupported-filter.pdf'] = compressed_pdf([b'BT /F1 10 Tf (Synthetic PDF) Tj ET'], '/RunLengthDecode')

image = Image.new('RGB', (620, 130), 'white')
draw = ImageDraw.Draw(image)
font = ImageFont.truetype(r'C:\Windows\Fonts\msyh.ttc', 42)
draw.text((20, 25), '\u672c\u673a\u626b\u63cf\u8d44\u6599\u5bfc\u5165\u9a8c\u8bc1', font=font, fill='black')
stream = io.BytesIO(); image.save(stream, format='PNG')
fixtures['scan.png'] = base64.b64encode(stream.getvalue()).decode('ascii')
print(json.dumps(fixtures))`;

function runFixturePython(script, { timeout = 15000, input } = {}) {
  const options = { encoding: 'utf8', windowsHide: true, timeout, input };
  try { return execFileSync('python', ['-c', script], options); }
  catch (error) {
    if (process.platform !== 'win32' || error.code !== 'ENOENT') throw error;
    return execFileSync('py', ['-3', '-c', script], options);
  }
}
function chineseOcrFixtureDir() {
  const directory = process.env.WORKBENCH_OCR_TESSDATA_DIR;
  if (!directory || !path.isAbsolute(directory)) throw new Error('Set WORKBENCH_OCR_TESSDATA_DIR to the pinned Chinese OCR fixture directory.');
  return path.normalize(directory);
}
const fixtureOutput = runFixturePython(FIXTURE_SCRIPT, { timeout: 20000 });
const fixtures = Object.fromEntries(Object.entries(JSON.parse(fixtureOutput)).map(([name, value]) => [name, Buffer.from(value, 'base64')]));
const temporaryRoots = new Set();

async function makeLibrary(options = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-local-document-import-'));
  temporaryRoots.add(stateDir);
  const ocrTempRoot = path.join(stateDir, 'ocr-temp');
  await fs.mkdir(ocrTempRoot);
  let owner = true;
  const library = createLocalDocumentLibrary({ stateDir, ocrTempRoot, isOwnerAction: () => owner, now: () => '2026-11-15T00:00:00.000Z', ...options });
  return { library, stateDir, setOwner: (value) => { owner = value; } };
}

function hangingChild() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  child.kill = () => {
    child.killed = true;
    setImmediate(() => { child.closed = true; child.emit('close', 1, null); });
    return true;
  };
  return child;
}

afterEach(async () => {
  for (const root of temporaryRoots) await fs.rm(root, { recursive: true, force: true });
  temporaryRoots.clear();
});

describe('local document library', () => {
  it('preserves nested DOCX table columns in extracted text and source hit ranges', async () => {
    const { library } = await makeLibrary();
    const preview = await library.preview({ name: 'nested.docx', lastModified: 1, base64: fixtures['nested.docx'].toString('base64') });
    expect(preview.text).toContain('Nested left\tNested right');
    const saved = await library.confirm(preview.token);
    const document = await library.read(saved.id);
    const [hit] = await library.search('Nested right');
    expect(hit.match.locator).toMatchObject({ kind: 'docx-table-row', table: 1, number: 1 });
    expect(document.text.slice(hit.match.locator.start + document.layout.textStart, hit.match.locator.end + document.layout.textStart)).toContain('Nested left\tNested right');
  });

  it('previews DOCX, then saves and reads a verified local copy only after confirmation', async () => {
    const { library, stateDir } = await makeLibrary();
    const originalPath = path.join(stateDir, 'selected-original.docx');
    await fs.writeFile(originalPath, fixtures['sample.docx']);
    const originalHash = createHash('sha256').update(await fs.readFile(originalPath)).digest('hex');
    const preview = await library.preview({ name: 'sample.docx', lastModified: 1_795_000_000_000, base64: fixtures['sample.docx'].toString('base64') });
    expect(preview.text).toContain('Synthetic DOCX import marker');
    expect(await fs.access(path.join(stateDir, 'imported-documents')).then(() => true, () => false)).toBe(false);
    const saved = await library.confirm(preview.token);
    expect(createHash('sha256').update(await fs.readFile(originalPath)).digest('hex')).toBe(originalHash);
    const sourcePath = path.join(stateDir, 'imported-documents', saved.id, 'source.docx');
    expect(await fs.readFile(sourcePath)).toEqual(fixtures['sample.docx']);
    const document = await library.read(saved.id);
    expect(document.text).toContain('Synthetic DOCX import marker');
    expect((await library.search('DOCX import marker'))[0].id).toBe(saved.id);
    const [row] = await library.search('Continuation marker');
    expect(row.match).toMatchObject({ documentSha256: document.documentSha256, locator: { kind: 'docx-table-row', table: 1, number: 2 } });
    const body = document.text.slice(document.layout.textStart);
    expect(body.slice(row.match.start, row.match.end)).toBe('Continuation marker');
    expect(body.slice(row.match.locator.start, row.match.locator.end)).toContain('Continuation marker\t17');
    await expect(library.readSource({ id: saved.id, sha256: originalHash })).resolves.toEqual({
      name: 'sample.docx', sha256: originalHash, base64: fixtures['sample.docx'].toString('base64'),
    });
    await expect(library.readSource({ id: saved.id, sha256: '0'.repeat(64) })).rejects.toThrow('import-library-source-integrity-check-failed');
    await fs.appendFile(path.join(stateDir, 'imported-documents', saved.id, 'document.md'), '\nChanged');
    await expect(library.read(saved.id)).rejects.toThrow('import-library-document-integrity-check-failed');
  });

  it('bounds repeated search matches and keeps their offsets tied to the saved text version', async () => {
    const { library } = await makeLibrary();
    const body = 'case [A] and A'.repeat(55);
    const preview = await library.preview({ name: 'matches.txt', lastModified: 1, base64: Buffer.from(body).toString('base64') });
    const saved = await library.confirm(preview.token);
    const document = await library.read(saved.id);
    const [result] = await library.search('[a]');
    expect(result.id).toBe(saved.id);
    expect(result.matchesTruncated).toBe(true);
    expect(result.matches).toHaveLength(50);
    expect(result.match).toEqual(result.matches[0]);
    for (const [index, match] of result.matches.entries()) {
      expect(match.locator).toBeNull();
      expect(match.start).toBe(result.match.start + index * 'case [A] and A'.length);
      expect(document.text.slice(match.start, match.end)).toBe('[A]');
      expect(match.documentSha256).toBe(document.documentSha256);
    }
  });

  it('preserves text PDF extraction and OCRs full image and textless pages', async () => {
    const { library } = await makeLibrary();
    const preview = await library.preview({ name: 'sample.pdf', lastModified: 1, base64: fixtures['sample.pdf'].toString('base64') });
    expect(preview.text).toContain('Synthetic PDF import marker');
    expect(preview.extraction).toBe('pdf-text');
    expect(preview.layout.locations).toMatchObject([{ kind: 'pdf-page', number: 1, method: 'text' }, { kind: 'pdf-page', number: 2, method: 'text' }]);
    const processRecords = [];
    const { library: scannedLibrary } = await makeLibrary({ spawnProcess(command, args, options) {
      const startedAt = new Date().toISOString();
      const child = spawn(command, args, options);
      const codeArgument = args.find((argument) => argument.length > 1000);
      const record = { pid: child.pid, parentPid: process.pid, command, args: codeArgument
        ? { codeLength: Buffer.byteLength(codeArgument), codeSha256: createHash('sha256').update(codeArgument).digest('hex') }
        : args, startedAt, closedAt: null, exitCode: null, signal: null };
      processRecords.push(record);
      child.once('close', (exitCode, signal) => { record.closedAt = new Date().toISOString(); record.exitCode = exitCode; record.signal = signal; });
      return child;
    } });
    const scanned = await scannedLibrary.preview({ name: 'scanned.pdf', lastModified: 1, base64: fixtures['scanned.pdf'].toString('base64') });
    expect(scanned.text.replace(/\s/g, '')).toContain('SCANPAGEALPHA');
    expect(scanned.extraction).toBe('pdf-page-ocr');
    expect(processRecords.map((record) => record.command)).toEqual(expect.arrayContaining(['python', 'tesseract']));
    expect(processRecords.every((record) => record.closedAt && Number.isInteger(record.pid))).toBe(true);
    if (process.env.PDF_OCR_PROCESS_EVIDENCE === '1') process.stdout.write(`PDF_OCR_CHILDREN=${JSON.stringify(processRecords)}\n`);
    const mixed = await library.preview({ name: 'mixed.pdf', lastModified: 1, base64: fixtures['mixed.pdf'].toString('base64') });
    expect(mixed.text).toContain('TEXT PAGE BETA');
    expect(mixed.text.replace(/\s/g, '')).toContain('SCANPAGEALPHA');
    expect(mixed.extraction).toBe('pdf-text-and-page-ocr');
    expect(mixed.layout.locations.map(({ number, method }) => [number, method])).toEqual([[1, 'ocr'], [2, 'text'], [3, 'ocr']]);
    const mixedSaved = await library.confirm(mixed.token);
    const [pageHit] = await library.search('TEXT PAGE BETA');
    expect(pageHit).toMatchObject({ id: mixedSaved.id, match: { locator: { kind: 'pdf-page', number: 2, method: 'text' } } });
    const [repeated] = await library.search('ALPHA');
    expect(repeated.matchesTruncated).toBe(false);
    expect(repeated.matches.map(({ locator }) => locator.number)).toEqual([1, 3]);
    const hiddenLayerText = runFixturePython("import base64,io,sys; from pypdf import PdfReader; print(PdfReader(io.BytesIO(base64.b64decode(sys.stdin.read()))).pages[0].extract_text())", { input: fixtures['masked-overlay.pdf'].toString('base64') });
    expect(hiddenLayerText).toContain('MASKED_SECRET_DO_NOT_IMPORT');
    const masked = await library.preview({ name: 'masked-overlay.pdf', lastModified: 1, base64: fixtures['masked-overlay.pdf'].toString('base64') });
    expect(masked.text.replace(/_/g, ' ')).toContain('VISIBLE VECTOR TAG');
    expect(masked.text.replace(/\s/g, '')).toContain('SCANPAGEALPHA');
    expect(masked.text).not.toContain('MASKED_SECRET_DO_NOT_IMPORT');
    expect(masked.extraction).toBe('pdf-page-ocr');
    const { library: forcedLibrary } = await makeLibrary();
    const forced = await forcedLibrary.preview({ name: 'scanned.pdf', lastModified: 1, base64: fixtures['scanned.pdf'].toString('base64'), pdfOcrMode: 'page-ocr' });
    expect(forced.text.replace(/\s/g, '')).toContain('SCANPAGEALPHA');
    expect(forced.extraction).toBe('pdf-page-ocr');
    const empty = runFixturePython("import base64,io; from pypdf import PdfWriter; b=io.BytesIO(); w=PdfWriter(); w.add_blank_page(width=10,height=10); w.write(b); print(base64.b64encode(b.getvalue()).decode())").trim();
    await expect(library.preview({ name: 'blank.pdf', lastModified: 1, base64: empty })).rejects.toThrow('import-pdf-no-searchable-text');
  });

  it('rejects PDF OCR page and render pixel budgets before saving a preview', async () => {
    const { library, stateDir } = await makeLibrary();
    for (const [name, code] of [
      ['ocr-page-limit.pdf', 'import-pdf-ocr-page-limit-exceeded'],
      ['ocr-dimension-limit.pdf', 'import-pdf-ocr-page-pixels-exceeded'],
      ['ocr-total-pixel-limit.pdf', 'import-pdf-ocr-total-pixels-exceeded'],
    ]) {
      await expect(library.preview({ name, lastModified: 1, base64: fixtures[name].toString('base64'), pdfOcrMode: 'page-ocr' })).rejects.toThrow(code);
    }
    expect(await fs.access(path.join(stateDir, 'imported-documents')).then(() => true, () => false)).toBe(false);
    expect(await fs.readdir(path.join(stateDir, 'ocr-temp'))).toEqual([]);
  });

  it('preflights XObject and inline image geometry and bounded stream bytes before rendering', async () => {
    const rendererGuard = String.raw`import pypdfium2 as _pdfium
def _reject_native_renderer(_raw):
    raise ValueError('import-test-renderer-reached')
_pdfium.PdfDocument = _reject_native_renderer
`;
    const { library, stateDir } = await makeLibrary({ spawnProcess(command, args, options) {
      if (command !== 'python') return spawn(command, args, options);
      const codeIndex = args.indexOf('-c') + 1;
      expect(codeIndex > 0).toBe(true);
      expect(args[codeIndex].match(/pdfium_document = pdfium\.PdfDocument\(raw\)/g)).toHaveLength(1);
      return spawn(command, [...args.slice(0, codeIndex), `${rendererGuard}${args[codeIndex]}`, ...args.slice(codeIndex + 1)], options);
    } });
    for (const [name, code] of [
      ['oversized-image-dimensions.pdf', 'import-pdf-ocr-page-pixels-exceeded'],
      ['oversized-inline-image.pdf', 'import-pdf-ocr-page-pixels-exceeded'],
      ['oversized-flate-image.pdf', 'import-compression-limit-exceeded'],
      ['dct-image-dimension-mismatch.pdf', 'import-pdf-image-dimensions-invalid'],
    ]) {
      for (const pdfOcrMode of ['auto', 'page-ocr']) {
        await expect(library.preview({ name, lastModified: 1, base64: fixtures[name].toString('base64'), pdfOcrMode })).rejects.toThrow(code);
      }
    }
    expect(await fs.access(path.join(stateDir, 'imported-documents')).then(() => true, () => false)).toBe(false);
    expect(await fs.readdir(path.join(stateDir, 'ocr-temp'))).toEqual([]);
  });

  it('rejects indirect-filter and aggregate Flate expansion before saving a preview', async () => {
    const { library, stateDir } = await makeLibrary();
    for (const fixture of ['oversized-indirect.pdf', 'oversized-total.pdf']) {
      const bytes = fixtures[fixture];
      expect(bytes.length).toBeLessThan(15 * 1024 * 1024);
      await expect(library.preview({ name: fixture, lastModified: 1, base64: bytes.toString('base64') }))
        .rejects.toThrow('import-compression-limit-exceeded');
    }
    await expect(library.preview({ name: 'unsupported-filter.pdf', lastModified: 1, base64: fixtures['unsupported-filter.pdf'].toString('base64') }))
      .rejects.toThrow('import-pdf-filter-not-supported');
    expect(await fs.access(path.join(stateDir, 'imported-documents')).then(() => true, () => false)).toBe(false);
  });

  it('extracts plain text and rejects a linked library root', async () => {
    const { library, stateDir } = await makeLibrary();
    const text = await library.preview({ name: 'sample.txt', lastModified: 3, base64: Buffer.from('Synthetic plain-text marker', 'utf8').toString('base64') });
    expect(text.text).toContain('Synthetic plain-text marker');
    const oversizedText = Buffer.alloc(512 * 1024 + 1, 65).toString('base64');
    await expect(library.preview({ name: 'oversized.txt', lastModified: 4, base64: oversizedText })).rejects.toThrow('import-text-limit-exceeded');
    const root = path.join(stateDir, 'imported-documents');
    const target = path.join(stateDir, 'outside-library');
    await fs.mkdir(target);
    await fs.symlink(target, root, 'junction');
    try { await expect(library.list()).rejects.toThrow('import-library-path-not-trusted'); }
    finally { await fs.unlink(root); }
  });

  it('highlights a verified text hit when there is no page or paragraph locator', async () => {
    const { library } = await makeLibrary();
    const excerpt = '合成命中';
    const preview = await library.preview({ name: 'sample.txt', lastModified: 3,
      base64: Buffer.from(`📄 正文前缀\n${excerpt}\n后文 ${excerpt}`).toString('base64') });
    const saved = await library.confirm(preview.token);
    const [result] = await library.search(excerpt);
    const document = await library.read(saved.id);
    expect(result.match).toMatchObject({ index: -1, locator: null, documentSha256: document.documentSha256 });
    expect(document.text.slice(result.match.start, result.match.end)).toBe(excerpt);
    const render = (matches) => renderToStaticMarkup(React.createElement(ImportedDocumentText, { document, matches }));
    expect(render(result.matches)).toContain(`<mark>${excerpt}</mark>`);
    expect(render(result.matches)).toContain('检索命中');
    const stale = render(result.matches.map((match) => ({ ...match, documentSha256: '0'.repeat(64) })));
    expect(stale).toContain('提取版本无法核对');
    expect(stale).not.toContain('<mark>');
    expect(stale).not.toContain('检索命中');
  });

  it('uses only the pinned local chi_sim OCR model for a synthetic scan', async () => {
    const tessdataDir = chineseOcrFixtureDir();
    const { library } = await makeLibrary({ tessdataDir });
    const preview = await library.preview({ name: 'scan.png', lastModified: 2, base64: fixtures['scan.png'].toString('base64') });
    expect(preview.language).toBe('chi_sim');
    expect(preview.text.replace(/\s/g, '')).toContain('本机扫描资料导入验证');
  });

  it('persists explicit Owner OCR settings, overrides the legacy environment, and invalidates staged previews', async () => {
    const tessdataDir = chineseOcrFixtureDir();
    const { library, stateDir, setOwner } = await makeLibrary({ tessdataDir });
    expect(library.getLocation()).toMatchObject({ ocrLanguage: 'chi_sim', ocrLanguageSource: 'environment' });
    const staged = await library.preview({ name: 'sample.txt', lastModified: 3, base64: Buffer.from('Synthetic plain-text marker').toString('base64') });
    await expect(library.configureOcr({ language: 'eng', tessdataDir: null })).resolves.toMatchObject({ ocrLanguage: 'eng', ocrLanguageSource: 'owner', tessdataDir: null });
    await expect(library.confirm(staged.token)).rejects.toThrow('import-preview-not-found');
    expect(JSON.parse(await fs.readFile(path.join(stateDir, 'ocr-settings.json'), 'utf8'))).toEqual({ language: 'eng', tessdataDir: null });
    const restarted = createLocalDocumentLibrary({ stateDir, tessdataDir, isOwnerAction: () => true });
    expect(restarted.getLocation()).toMatchObject({ ocrLanguage: 'eng', ocrLanguageSource: 'owner' });
    await expect(restarted.configureOcr({ language: 'chi_sim', tessdataDir })).resolves.toMatchObject({ ocrLanguage: 'chi_sim', tessdataDir });
    const restored = createLocalDocumentLibrary({ stateDir, tessdataDir, isOwnerAction: () => true });
    expect(restored.getLocation()).toMatchObject({ ocrLanguage: 'chi_sim', ocrLanguageSource: 'owner', tessdataDir });
    setOwner(false);
    await expect(library.configureOcr({ language: 'eng', tessdataDir: null })).rejects.toThrow('import-owner-required');
  });

  it('does not persist invalid chi_sim data and refuses OCR setting changes while previewing', async () => {
    const { library, stateDir } = await makeLibrary();
    const wrongDirectory = path.join(stateDir, 'wrong-tessdata');
    await fs.mkdir(wrongDirectory);
    await fs.writeFile(path.join(wrongDirectory, 'chi_sim.traineddata'), 'not the pinned model');
    await expect(library.configureOcr({ language: 'chi_sim', tessdataDir: wrongDirectory })).rejects.toThrow('import-ocr-language-data-invalid');
    const oversizedDirectory = path.join(stateDir, 'oversized-tessdata');
    await fs.mkdir(oversizedDirectory);
    const oversizedModel = await fs.open(path.join(oversizedDirectory, 'chi_sim.traineddata'), 'w');
    try { await oversizedModel.truncate(8 * 1024 * 1024); }
    finally { await oversizedModel.close(); }
    await expect(library.configureOcr({ language: 'chi_sim', tessdataDir: oversizedDirectory })).rejects.toThrow('import-ocr-language-data-invalid');
    expect(await fs.access(path.join(stateDir, 'ocr-settings.json')).then(() => true, () => false)).toBe(false);
    let started;
    const spawned = new Promise((resolve) => { started = resolve; });
    const active = await makeLibrary({ spawnProcess(command, args, options) {
      if (command !== 'tesseract') return spawn(command, args, options);
      const child = hangingChild();
      started(child);
      return child;
    } });
    const preview = active.library.preview({ name: 'scan.png', lastModified: 1, base64: fixtures['scan.png'].toString('base64'), operationId: '44444444-4444-4444-4444-444444444444' });
    const child = await spawned;
    await expect(active.library.configureOcr({ language: 'eng', tessdataDir: null })).rejects.toThrow('import-ocr-settings-busy');
    active.library.cancelPreview('44444444-4444-4444-4444-444444444444');
    await expect(preview).rejects.toThrow('import-preview-cancelled');
    expect(child.closed).toBe(true);
  });

  it('recovers from an oversized private OCR settings file without blocking library startup', async () => {
    const { library, stateDir } = await makeLibrary();
    await fs.writeFile(path.join(stateDir, 'ocr-settings.json'), Buffer.alloc(4097, 65));
    const restarted = createLocalDocumentLibrary({ stateDir, isOwnerAction: () => true });
    expect(restarted.getLocation()).toMatchObject({ ocrLanguage: 'eng', ocrSettingsInvalid: true });
    await expect(restarted.configureOcr({ language: 'eng', tessdataDir: null })).resolves.toMatchObject({ ocrSettingsInvalid: false, tessdataDir: null });
  });

  it('does not follow a linked OCR settings file and can replace the link with Owner settings', async () => {
    const { stateDir } = await makeLibrary();
    const settingsPath = path.join(stateDir, 'ocr-settings.json');
    const target = path.join(stateDir, 'outside-settings.json');
    const targetContent = JSON.stringify({ language: 'chi_sim', tessdataDir: 'F:\\AI\\unapproved' });
    await fs.writeFile(target, targetContent);
    try { await fs.symlink(target, settingsPath, 'file'); }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return; throw error; }
    const restarted = createLocalDocumentLibrary({ stateDir, isOwnerAction: () => true });
    expect(restarted.getLocation()).toMatchObject({ ocrLanguage: 'eng', ocrSettingsInvalid: true });
    await expect(restarted.configureOcr({ language: 'eng', tessdataDir: null })).resolves.toMatchObject({ ocrSettingsInvalid: false });
    expect(await fs.readFile(target, 'utf8')).toBe(targetContent);
  });

  it('waits for an in-flight OCR configuration write during Host close', async () => {
    const tessdataDir = chineseOcrFixtureDir();
    const { library, stateDir } = await makeLibrary();
    const configuring = library.configureOcr({ language: 'chi_sim', tessdataDir });
    const closing = library.close();
    await expect(configuring).resolves.toMatchObject({ ocrLanguage: 'chi_sim' });
    await expect(closing).resolves.toBeUndefined();
    expect(JSON.parse(await fs.readFile(path.join(stateDir, 'ocr-settings.json'), 'utf8'))).toMatchObject({ language: 'chi_sim' });
  });

  it.each([
    ['cancellation', 'import-preview-cancelled'],
    ['a page failure', 'import-ocr-failed'],
  ])('drains both OCR children and leaves later pages unstarted after %s', async (cause, expected) => {
    const children = [];
    let notifyBatch;
    const started = new Promise(resolve => { notifyBatch = resolve; });
    const { library, stateDir } = await makeLibrary({ spawnProcess(command, args, options) {
      if (command !== 'tesseract') return spawn(command, args, options);
      const child = hangingChild();
      children.push(child);
      if (children.length === 2) notifyBatch();
      return child;
    } });
    try {
      const operationId = '22222222-2222-2222-2222-222222222222';
      const preview = library.preview({ name: 'three-scans.pdf', lastModified: 1, base64: fixtures['three-scans.pdf'].toString('base64'), operationId });
      const rejected = expect(preview).rejects.toThrow(expected);
      await Promise.race([started, preview]);
      if (cause === 'cancellation') {
        expect(library.cancelPreview(operationId)).toBe(true);
        expect(children[0].killed).toBe(true);
      } else {
        children[0].closed = true;
        children[0].emit('close', 1, null);
      }
      await rejected;
      expect(children).toHaveLength(2);
      expect(children.every(child => child.closed)).toBe(true);
      expect(children[1].killed).toBe(true);
      expect(await fs.readdir(path.join(stateDir, 'ocr-temp'))).toEqual([]);
      expect(library.cancelPreview(operationId)).toBe(false);
    } finally {
      await library.close();
    }
  });

  it('waits for its own OCR child to close after cancellation and library shutdown', async () => {
    let child;
    let childStarts = 0;
    let started;
    const spawned = new Promise((resolve) => { started = resolve; });
    const { library, stateDir } = await makeLibrary({ spawnProcess(command, args, options) {
      if (command !== 'tesseract') return spawn(command, args, options);
      childStarts++;
      child = hangingChild();
      started();
      return child;
    } });
    const operationId = '11111111-1111-1111-1111-111111111111';
    const preview = library.preview({ name: 'scan.png', lastModified: 1, base64: fixtures['scan.png'].toString('base64'), operationId });
    await spawned;
    await expect(library.preview({ name: 'scan.png', lastModified: 1, base64: fixtures['scan.png'].toString('base64'), operationId: '33333333-3333-3333-3333-333333333333' })).rejects.toThrow('import-preview-already-running');
    expect(childStarts).toBe(1);
    expect(library.cancelPreview(operationId)).toBe(true);
    await expect(preview).rejects.toThrow('import-preview-cancelled');
    expect(child.closed).toBe(true);
    expect(await fs.readdir(path.join(stateDir, 'ocr-temp'))).toEqual([]);
    await library.close();
    await expect(library.preview({ name: 'scan.png', lastModified: 1, base64: fixtures['scan.png'].toString('base64') })).rejects.toThrow('import-library-closed');
  });

  it('aborts and waits for in-flight OCR when the library closes', async () => {
    let child;
    let started;
    const spawned = new Promise((resolve) => { started = resolve; });
    const { library, stateDir } = await makeLibrary({ spawnProcess(command, args, options) {
      if (command !== 'tesseract') return spawn(command, args, options);
      child = hangingChild();
      started();
      return child;
    } });
    const operationId = '22222222-2222-2222-2222-222222222222';
    const preview = library.preview({ name: 'scan.png', lastModified: 1, base64: fixtures['scan.png'].toString('base64'), operationId });
    await spawned;
    const closing = library.close();
    await expect(preview).rejects.toThrow('import-preview-cancelled');
    await closing;
    expect(child.closed).toBe(true);
    await expect(library.preview({ name: 'scan.png', lastModified: 1, base64: fixtures['scan.png'].toString('base64') })).rejects.toThrow('import-library-closed');
    await expect(library.confirm('00000000-0000-0000-0000-000000000000')).rejects.toThrow('import-library-closed');
    expect(await fs.readdir(path.join(stateDir, 'ocr-temp'))).toEqual([]);
  });

  it('kills and waits for an OCR child on its per-page timeout', async () => {
    let child;
    let started;
    const spawned = new Promise((resolve) => { started = resolve; });
    const { library, stateDir } = await makeLibrary({ ocrPageTimeoutMs: 10, spawnProcess(command, args, options) {
      if (command !== 'tesseract') return spawn(command, args, options);
      child = hangingChild();
      started();
      return child;
    } });
    const preview = library.preview({ name: 'scan.png', lastModified: 1, base64: fixtures['scan.png'].toString('base64') });
    await spawned;
    await expect(preview).rejects.toThrow('import-ocr-timeout');
    expect(child.closed).toBe(true);
    expect(await fs.readdir(path.join(stateDir, 'ocr-temp'))).toEqual([]);
    await library.close();
  });

  it('waits for a confirmed local copy write before library shutdown resolves', async () => {
    const { library, stateDir } = await makeLibrary();
    const preview = await library.preview({ name: 'sample.txt', lastModified: 1, base64: Buffer.from('Confirm before close').toString('base64') });
    const confirmation = library.confirm(preview.token);
    const closing = library.close();
    const [saved] = await Promise.all([confirmation, closing]);
    expect(await fs.access(path.join(stateDir, 'imported-documents', saved.id, 'source.txt')).then(() => true, () => false)).toBe(true);
    await expect(library.confirm(preview.token)).rejects.toThrow('import-library-closed');
  });

  it('rejects spoofed file extensions, zip bombs, and non-owner calls before writing', async () => {
    const { library, setOwner, stateDir } = await makeLibrary();
    await expect(library.preview({ name: 'fake.pdf', lastModified: 1, base64: Buffer.from('not a PDF').toString('base64') })).rejects.toThrow('import-file-signature-invalid');
    const bomb = runFixturePython("import base64,io,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED); z.writestr('word/document.xml',b'A'*1000000); z.close(); print(base64.b64encode(b.getvalue()).decode())").trim();
    await expect(library.preview({ name: 'bomb.docx', lastModified: 1, base64: bomb })).rejects.toThrow('import-compression-limit-exceeded');
    setOwner(false);
    await expect(library.list()).rejects.toThrow('import-owner-required');
    expect(await fs.access(path.join(stateDir, 'imported-documents')).then(() => true, () => false)).toBe(false);
  });
});
