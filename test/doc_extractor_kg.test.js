import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { buildZip, crc32 } from '../src/zip.js';
import { EXTRACTOR_LIMITS, readZipEntries, extractDocument } from '../src/doc_extractor.js';
import { KG_VERSION_SCHEMA_SQL, jaroWinkler, kgVersioningMethods } from '../src/features/kg_versioning.js';
import { caught, code, fakeClock, makeEngine } from './helpers.js';

/** Build a ZIP archive supporting method 0 (store) and method 8 (deflate) + optional data descriptor flag. */
function buildDeflateZip(files, { useDataDescriptor = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name.replace(/\\/g, '/'), 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const method = f.method ?? 8;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const flags = 0x0800 | (useDataDescriptor ? 0x0008 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(useDataDescriptor ? 0 : crc, 14);
    local.writeUInt32LE(useDataDescriptor ? 0 : comp.length, 18);
    local.writeUInt32LE(useDataDescriptor ? 0 : raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const parts = [local, name, comp];
    if (useDataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(comp.length, 8);
      dd.writeUInt32LE(raw.length, 12);
      parts.push(dd);
    }
    locals.push(...parts);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(f.fakeUncompressedSize ?? raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += parts.reduce((sum, b) => sum + b.length, 0);
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

/** Build a valid multi-page PDF with either uncompressed or FlateDecode content streams. */
function buildPdf(pageStreams, { compress = false } = {}) {
  const objects = [];
  // Obj 1: Catalog, Obj 2: Pages
  const pageObjNums = [];
  let nextObj = 3;
  const pageDefs = [];
  for (const streamContent of pageStreams) {
    const pageNum = nextObj++;
    const contentNum = nextObj++;
    pageObjNums.push(pageNum);
    pageDefs.push({ pageNum, contentNum, streamContent });
  }
  objects.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'));
  objects.push(Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>\nendobj\n`, 'latin1'));
  for (const { pageNum, contentNum, streamContent } of pageDefs) {
    objects.push(Buffer.from(`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${contentNum} 0 R >>\nendobj\n`, 'latin1'));
    const raw = Buffer.isBuffer(streamContent) ? streamContent : Buffer.from(streamContent, 'latin1');
    const body = compress ? deflateSync(raw) : raw;
    const dict = compress
      ? `<< /Length ${body.length} /Filter /FlateDecode >>`
      : `<< /Length ${body.length} >>`;
    objects.push(Buffer.concat([
      Buffer.from(`${contentNum} 0 obj\n${dict}\nstream\n`, 'latin1'),
      body,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]));
  }
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n', 'latin1'),
    ...objects,
    Buffer.from('%%EOF\n', 'latin1'),
  ]);
}

function makeKgEngine(opts = {}) {
  const e = makeEngine(opts);
  Object.assign(e, kgVersioningMethods);
  e.ensureKgVersionSchema();
  return e;
}

// =====================================================================
// 1. Document Extractor & Zero-Dep ZIP Reader
// =====================================================================

test('doc_extractor: EXTRACTOR_LIMITS matches exact frozen contract', () => {
  assert.deepEqual(EXTRACTOR_LIMITS, {
    maxInputBytes: 50 * 1024 * 1024,
    maxExtractedChars: 2_000_000,
    maxSheets: 50,
    maxRowsPerSheet: 5000,
    maxPages: 500,
  });
  assert.equal(Object.isFrozen(EXTRACTOR_LIMITS), true);
});

test('doc_extractor: readZipEntries reads store ZIP from zip.js and deflate ZIP with data descriptors', () => {
  const storeBuf = buildZip([
    { name: 'hello.txt', data: 'Xin chào DeepSea' },
    { name: 'sub/info.xml', data: '<root>OK</root>' },
  ]);
  const storeEntries = readZipEntries(storeBuf);
  assert.equal(storeEntries.length, 2);
  assert.equal(storeEntries[0].name, 'hello.txt');
  assert.equal(storeEntries[0].data.toString('utf8'), 'Xin chào DeepSea');
  assert.equal(storeEntries[0].crcOk, true);

  const deflateBuf = buildDeflateZip([
    { name: 'a.txt', data: 'Deflate payload tiếng Việt '.repeat(50), method: 8 },
    { name: 'b.txt', data: 'Stored entry', method: 0 },
  ], { useDataDescriptor: true });
  const defEntries = readZipEntries(deflateBuf);
  assert.equal(defEntries.length, 2);
  assert.equal(defEntries[0].data.toString('utf8'), 'Deflate payload tiếng Việt '.repeat(50));
  assert.equal(defEntries[0].crcOk, true);
  assert.equal(defEntries[1].data.toString('utf8'), 'Stored entry');
});

test('doc_extractor: readZipEntries and extractDocument reject zip bombs and oversized inputs', () => {
  // 2 MiB of zeros compresses to ~2 KiB -> ratio ~1000x
  const bombData = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const bombZip = buildDeflateZip([{ name: 'word/document.xml', data: bombData, method: 8 }]);
  assert.throws(() => readZipEntries(bombZip), /zip|bomb|ratio|size|limit/i);

  // Deceptive header lying about uncompressed size
  const deceptiveZip = buildDeflateZip([{ name: 'word/document.xml', data: bombData, method: 8, fakeUncompressedSize: 64 }]);
  assert.throws(() => readZipEntries(deceptiveZip, { maxEntryBytes: 64 * 1024 }), /zip|bomb|size|limit/i);

  const bombRes = extractDocument(bombZip, { filename: 'bomb.docx' });
  assert.equal(bombRes.status, 'extract_failed');
  assert.equal(bombRes.indexStatus, 'extract_failed');
  assert.ok(bombRes.error);

  // Input size cap rejection via custom maxInputBytes
  const tooBig = extractDocument(Buffer.from('A'.repeat(2048)), { filename: 'big.txt', maxInputBytes: 1024 });
  assert.equal(tooBig.status, 'extract_failed');
  assert.match(tooBig.error, /size|limit|max/i);
});

test('doc_extractor: extracts DOCX paragraphs, headings, tables, XML entities, and page breaks', () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document>
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Báo cáo Quý 1 &amp; Kế hoạch</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Doanh thu đạt &gt; 12 tỷ &#273;ồng.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Khu vực</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Doanh số</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Miền Bắc</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>7 tỷ</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:r><w:br w:type="page"/></w:r>
      <w:pPr><w:pStyle w:val="Heading2"/></w:pPr>
      <w:r><w:t>Phụ lục &lt;A&gt;</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Ghi chú trang hai.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;
  const docx = buildDeflateZip([{ name: 'word/document.xml', data: docXml }], { useDataDescriptor: true });
  const res = extractDocument(docx, { filename: 'report.docx' });
  assert.equal(res.status, 'indexed');
  assert.equal(res.format, 'docx');
  assert.equal(res.needsOcr, false);
  assert.equal(res.truncated, false);
  assert.equal(res.error, null);
  assert.match(res.text, /Báo cáo Quý 1 & Kế hoạch/);
  assert.match(res.text, /Doanh thu đạt > 12 tỷ đồng\./);
  assert.match(res.text, /Khu vực.*Doanh số/);
  assert.match(res.text, /Miền Bắc.*7 tỷ/);
  assert.match(res.text, /Phụ lục <A>/);
  assert.match(res.text, /Ghi chú trang hai\./);
  assert.ok(res.passages.some((p) => p.location.page === 1 && p.location.heading === 'Báo cáo Quý 1 & Kế hoạch'));
  assert.ok(res.passages.some((p) => p.location.page === 2 && p.location.heading === 'Phụ lục <A>'));

  // Magic-byte auto-detection without filename
  const auto = extractDocument(docx);
  assert.equal(auto.format, 'docx');
  assert.equal(auto.status, 'indexed');
});

test('doc_extractor: extracts XLSX shared strings, inline strings, sheet provenance, and enforces maxRowsPerSheet', () => {
  const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook><sheets>
  <sheet name="Doanh thu" sheetId="1" r:id="rId1"/>
  <sheet name="Tồn kho" sheetId="2" r:id="rId2"/>
</sheets></workbook>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships>
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
</Relationships>`;
  const sharedStrings = `<?xml version="1.0" encoding="UTF-8"?>
<sst>
  <si><t>Sản phẩm</t></si>
  <si><t>Giá bán</t></si>
  <si><r><t>Nước mắm </t></r><r><t>Loại 1</t></r></si>
</sst>`;
  const sheet1 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet><sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
  <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>285000</v></c></row>
  <row r="3"><c r="A3" t="inlineStr"><is><t>Tương ớt</t></is></c><c r="B3"><v>45000</v></c></row>
  <row r="4"><c r="A4" t="inlineStr"><is><t>Hàng dư</t></is></c><c r="B4"><v>10000</v></c></row>
</sheetData></worksheet>`;
  const sheet2 = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet><sheetData>
  <row r="1"><c r="A1" t="inlineStr"><is><t>Kho Hà Nội</t></is></c><c r="B1"><v>500</v></c></row>
</sheetData></worksheet>`;

  const xlsx = buildDeflateZip([
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: rels },
    { name: 'xl/sharedStrings.xml', data: sharedStrings },
    { name: 'xl/worksheets/sheet2.xml', data: sheet2 },
    { name: 'xl/worksheets/sheet1.xml', data: sheet1 },
  ]);

  const full = extractDocument(xlsx, { filename: 'sales.xlsx' });
  assert.equal(full.status, 'indexed');
  assert.equal(full.format, 'xlsx');
  assert.equal(full.passages.length, 2);
  assert.equal(full.passages[0].location.sheet, 1);
  assert.equal(full.passages[0].location.sheetName, 'Doanh thu');
  assert.match(full.passages[0].text, /Nước mắm Loại 1/);
  assert.match(full.passages[0].text, /285000/);
  assert.match(full.passages[0].text, /Tương ớt/);
  assert.equal(full.passages[1].location.sheet, 2);
  assert.equal(full.passages[1].location.sheetName, 'Tồn kho');
  assert.match(full.passages[1].text, /Kho Hà Nội/);

  // Row cap enforcement
  const capped = extractDocument(xlsx, { filename: 'sales.xlsx', maxRowsPerSheet: 2 });
  assert.equal(capped.status, 'indexed');
  assert.equal(capped.truncated, true);
  assert.match(capped.passages[0].text, /Nước mắm Loại 1/);
  assert.doesNotMatch(capped.passages[0].text, /Hàng dư/);
});

test('doc_extractor: extracts PPTX slides sorted numerically with slide provenance', () => {
  const slideXml = (title, body) => `<?xml version="1.0" encoding="UTF-8"?>
<p:sld><p:cSld><p:spTree>
  <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
    <p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody>
  </p:sp>
  <p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:sld>`;

  // Intentionally add slide10 before slide2 to verify numeric sort
  const pptx = buildDeflateZip([
    { name: 'ppt/slides/slide10.xml', data: slideXml('Kết luận', 'Triển khai toàn quốc.') },
    { name: 'ppt/slides/slide1.xml', data: slideXml('Giới thiệu', 'DeepSea Memory Q4.') },
    { name: 'ppt/slides/slide2.xml', data: slideXml('Kiến trúc', 'Mã hoá AES-256-GCM.') },
  ]);

  const res = extractDocument(pptx, { filename: 'deck.pptx' });
  assert.equal(res.status, 'indexed');
  assert.equal(res.format, 'pptx');
  assert.deepEqual(res.passages.map((p) => p.location.slide), [1, 2, 10]);
  assert.match(res.passages[0].text, /DeepSea Memory Q4/);
  assert.match(res.passages[1].text, /Mã hoá AES-256-GCM/);
  assert.match(res.passages[2].text, /Triển khai toàn quốc/);
});

test('doc_extractor: extracts uncompressed and FlateDecode PDF text layers and flags scanned PDF as no_text_layer', () => {
  const plainPdf = buildPdf([
    'BT /F1 12 Tf 72 720 Td (Invoice \\(2026\\) Total) Tj T* [(Amount: ) -150 (285000 VND)] TJ ET',
    'BT /F1 12 Tf 72 720 Td (Page two summary) Tj ET',
  ], { compress: false });
  const r1 = extractDocument(plainPdf, { filename: 'invoice.pdf' });
  assert.equal(r1.status, 'indexed');
  assert.equal(r1.format, 'pdf');
  assert.equal(r1.needsOcr, false);
  assert.equal(r1.passages.length, 2);
  assert.equal(r1.passages[0].location.page, 1);
  assert.match(r1.passages[0].text, /Invoice \(2026\) Total/);
  assert.match(r1.passages[0].text, /Amount:\s+285000 VND/);
  assert.equal(r1.passages[1].location.page, 2);
  assert.match(r1.passages[1].text, /Page two summary/);

  const flatePdf = buildPdf([
    'BT /F1 12 Tf 72 720 Td (Compressed FlateDecode Stream OK) Tj ET',
  ], { compress: true });
  const r2 = extractDocument(flatePdf); // magic-byte detection
  assert.equal(r2.status, 'indexed');
  assert.equal(r2.format, 'pdf');
  assert.match(r2.text, /Compressed FlateDecode Stream OK/);

  // Scanned image-only PDF: valid %PDF- header, zero text operators
  const scannedPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
    + '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
    + '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n'
    + '4 0 obj\n<< /Length 22 >>\nstream\nq 600 0 0 800 0 0 cm /Im0 Do Q\nendstream\nendobj\n%%EOF\n',
    'latin1',
  );
  const r3 = extractDocument(scannedPdf, { filename: 'scan.pdf' });
  assert.equal(r3.status, 'no_text_layer');
  assert.equal(r3.indexStatus, 'no_text_layer');
  assert.equal(r3.format, 'pdf');
  assert.equal(r3.text, '');
  assert.deepEqual(r3.passages, []);
  assert.equal(r3.needsOcr, true);
  assert.equal(r3.error, null);
});

test('doc_extractor: cleans HTML script/style safely, splits MD headings, and enforces maxExtractedChars', () => {
  const html = `<!doctype html><html><head>
    <style>body { display: none; } .secret-css { content: "x"; }</style>
    <script>const stolen = "SHOULD_NEVER_APPEAR"; alert(1);</script>
  </head><body>
    <h1>Chính sách bán hàng</h1>
    <p>Chiết khấu &amp; ưu đãi đại lý cấp 1.</p>
    <!-- hidden html comment -->
    <h2>Thanh toán</h2>
    <p>Công nợ 30 ngày.</p>
    <script type="text/javascript">window.hack = true;</script>
  </body></html>`;
  const h = extractDocument(Buffer.from(html, 'utf8'), { filename: 'policy.html' });
  assert.equal(h.status, 'indexed');
  assert.equal(h.format, 'html');
  assert.doesNotMatch(h.text, /SHOULD_NEVER_APPEAR|display:\s*none|window\.hack|hidden html comment/);
  assert.match(h.text, /Chiết khấu & ưu đãi đại lý cấp 1/);
  assert.ok(h.passages.some((p) => p.location.heading === 'Chính sách bán hàng'));
  assert.ok(h.passages.some((p) => p.location.heading === 'Thanh toán'));

  const md = `# Mục Một\nNội dung phần một.\n\`\`\`bash\n# comment inside code fence\necho hi\n\`\`\`\n## Mục Hai\nNội dung phần hai.`;
  const m = extractDocument(Buffer.from(md, 'utf8'), { filename: 'notes.md' });
  assert.equal(m.status, 'indexed');
  assert.equal(m.format, 'md');
  assert.deepEqual(m.passages.map((p) => p.location.heading), ['Mục Một', 'Mục Hai']);

  const trunc = extractDocument(Buffer.from('Đoạn văn dài lặp lại nhiều lần. '.repeat(20), 'utf8'), {
    filename: 'long.txt',
    maxExtractedChars: 50,
  });
  assert.equal(trunc.status, 'indexed');
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.charCount <= 50);
  assert.equal(trunc.text.length, trunc.charCount);
});

// =====================================================================
// 2. Jaro-Winkler & Temporal KG Entity Versioning
// =====================================================================

test('kg_versioning: jaroWinkler computes exact accent-folded similarity in [0..1]', () => {
  assert.equal(jaroWinkler('Nguyễn Minh', 'Nguyen Minh'), 1);
  assert.equal(jaroWinkler('', 'abc'), 0);
  assert.equal(jaroWinkler('abc', ''), 0);
  assert.ok(Math.abs(jaroWinkler('MARTHA', 'MARHTA') - 0.961111) < 1e-4);
  const score = jaroWinkler('Công ty Acme VN', 'Công ty Acme Vietnam');
  assert.ok(score >= 0.88 && score <= 1, `expected >= 0.88, got ${score}`);
  assert.ok(jaroWinkler('Công ty Acme VN', 'Nhà máy Thủy sản Cà Mau') < 0.75);
});

test('kg_versioning: temporal entity versioning preserves history and isolates relations per version', async () => {
  const clock = fakeClock(Date.parse('2026-01-01T00:00:00Z'));
  const e = makeKgEngine({ now: clock, grants: { acme: { alice: 'rw', carol: 'r' }, other: { bob: 'rw' } } });
  assert.ok(KG_VERSION_SCHEMA_SQL.includes('kg_entities'));

  // Create target entities
  const teamSale = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'dept:sale-north',
    name: 'Đội Sales Miền Bắc', entityType: 'department', validFrom: '2026-01-01T00:00:00Z',
  });
  const ceoBoard = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'dept:exec-board',
    name: 'Ban Tổng Giám đốc', entityType: 'department', validFrom: '2026-01-01T00:00:00Z',
  });

  // v1 on 2026-01-01: Nguyễn Minh = Trưởng phòng Sale
  const v1 = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'emp:nguyen-minh',
    name: 'Nguyễn Minh', entityType: 'person',
    attributes: { role: 'Trưởng phòng Sale', region: 'Miền Bắc' },
    validFrom: '2026-01-01T00:00:00Z',
  });
  assert.equal(v1.version, 1);
  assert.equal(v1.validUntil, null);

  e.addEntityRelation({
    scopeId: 'acme', principalId: 'alice',
    fromEntityId: v1.entityId, toEntityId: teamSale.entityId,
    relation: 'manages', validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-06-01T00:00:00Z',
    sourceIds: ['src-hr-q1'],
  });

  // v2 on 2026-06-01: promoted to Giám đốc Kinh doanh
  clock.set(Date.parse('2026-06-01T00:00:00Z'));
  const v2 = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'emp:nguyen-minh',
    name: 'Nguyễn Minh', entityType: 'person',
    attributes: { role: 'Giám đốc Kinh doanh', region: 'Toàn quốc' },
    validFrom: '2026-06-01T00:00:00Z',
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.previousEntityId, v1.entityId);
  assert.notEqual(v2.entityId, v1.entityId);

  e.addEntityRelation({
    scopeId: 'acme', principalId: 'alice',
    fromEntityId: v2.entityId, toEntityId: ceoBoard.entityId,
    relation: 'reports_to', validFrom: '2026-06-01T00:00:00Z',
    sourceIds: ['src-hr-q3'],
  });

  // Time-travel query on 2026-03-01 -> v1 ("Trưởng phòng Sale") + manages relation
  const qMar = e.queryEntitiesAsOf({
    scopeId: 'acme', principalId: 'carol',
    asOf: '2026-03-01T00:00:00Z', query: 'nguyen minh',
  });
  assert.equal(qMar.items.length, 1);
  assert.equal(qMar.items[0].entityId, v1.entityId);
  assert.equal(qMar.items[0].attributes.role, 'Trưởng phòng Sale');
  assert.equal(qMar.items[0].relations.length, 1);
  assert.equal(qMar.items[0].relations[0].relation, 'manages');
  assert.equal(qMar.items[0].relations[0].toEntityId, teamSale.entityId);

  // Time-travel query on 2026-09-01 -> v2 ("Giám đốc Kinh doanh") + reports_to relation
  const qSep = e.queryEntitiesAsOf({
    scopeId: 'acme', principalId: 'carol',
    asOf: '2026-09-01T00:00:00Z', query: 'Nguyễn Minh',
  });
  assert.equal(qSep.items.length, 1);
  assert.equal(qSep.items[0].entityId, v2.entityId);
  assert.equal(qSep.items[0].attributes.role, 'Giám đốc Kinh doanh');
  assert.equal(qSep.items[0].relations.length, 1);
  assert.equal(qSep.items[0].relations[0].relation, 'reports_to');
  assert.equal(qSep.items[0].relations[0].toEntityId, ceoBoard.entityId);

  // Before creation -> empty
  const qBefore = e.queryEntitiesAsOf({
    scopeId: 'acme', principalId: 'carol',
    asOf: '2025-12-01T00:00:00Z', query: 'Nguyễn Minh',
  });
  assert.equal(qBefore.items.length, 0);

  // ACL, bounded session, purity gate, and cross-scope isolation checks
  const roErr = await caught(() => e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'carol', externalKey: 'emp:x', name: 'Trần Bình',
  }));
  assert.equal(roErr.code, code(4));

  const boundedErr = await caught(() => e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', session: { bounded: true },
    externalKey: 'emp:x', name: 'Trần Bình',
  }));
  assert.equal(boundedErr.code, code(11));

  const piiErr = await caught(() => e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'emp:leak',
    name: 'Trần Bình', attributes: { contact: 'leak@example.com' },
  }));
  assert.equal(piiErr.code, code(1));

  const crossScope = e.queryEntitiesAsOf({ scopeId: 'other', principalId: 'bob', asOf: '2026-09-01T00:00:00Z' });
  assert.equal(crossScope.items.length, 0);
});

// =====================================================================
// 3. Entity Dedup Scanner & Human Merge/Dismiss Resolution
// =====================================================================

test('kg_versioning: scanEntityDuplicates flags near-duplicates and resolveEntityDuplicate merges/dismisses cleanly', () => {
  const clock = fakeClock(Date.parse('2026-05-01T00:00:00Z'));
  const e = makeKgEngine({ now: clock });

  const a = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'org:acme-vn',
    name: 'Công ty Acme VN', entityType: 'organization',
  });
  clock.advance(1000);
  const b = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'org:acme-vietnam',
    name: 'Công ty Acme Vietnam', entityType: 'organization',
  });
  clock.advance(1000);
  e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'org:thuy-san-cm',
    name: 'Nhà máy Thủy sản Cà Mau', entityType: 'organization',
  });
  // Cosine-reordered pair
  clock.advance(1000);
  const c1 = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'org:log-hn-1',
    name: 'Acme Logistics Hanoi', entityType: 'organization',
  });
  clock.advance(1000);
  const c2 = e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'org:log-hn-2',
    name: 'Hanoi Logistics Acme', entityType: 'organization',
  });

  const scan = e.scanEntityDuplicates({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(scan.proposals.length, 2);

  const vnPair = scan.proposals.find((p) =>
    [p.entityAId, p.entityBId].sort().join('|') === [a.entityId, b.entityId].sort().join('|'));
  assert.ok(vnPair, 'should flag Công ty Acme VN vs Công ty Acme Vietnam');
  assert.ok(vnPair.jaroScore >= 0.88);

  const cosPair = scan.proposals.find((p) =>
    [p.entityAId, p.entityBId].sort().join('|') === [c1.entityId, c2.entityId].sort().join('|'));
  assert.ok(cosPair, 'should flag reordered tokens via cosine');
  assert.ok(cosPair.cosineScore >= 0.90);

  // Merge vnPair at t = mergeTime
  clock.advance(5000);
  const mergeTime = clock();
  const merged = e.resolveEntityDuplicate({
    scopeId: 'acme', principalId: 'alice', proposalId: vnPair.proposalId, choice: 'merge',
  });
  assert.equal(merged.status, 'merged');
  assert.equal(merged.survivorEntityId, a.entityId);
  assert.equal(merged.mergedEntityId, b.entityId);
  assert.ok(merged.aliasRelationId);

  // Merged duplicate disappears from live query, while survivor carries alias
  const liveAfter = e.queryEntitiesAsOf({ scopeId: 'acme', principalId: 'alice', asOf: mergeTime, query: 'Acme' });
  const idsAfter = liveAfter.items.map((x) => x.entityId);
  assert.ok(idsAfter.includes(a.entityId));
  assert.ok(!idsAfter.includes(b.entityId));
  const survivor = liveAfter.items.find((x) => x.entityId === a.entityId);
  assert.ok(survivor.aliases.some((al) => al.externalKey === 'org:acme-vietnam'));

  // Historical query before mergeTime still sees b
  const beforeMerge = e.queryEntitiesAsOf({ scopeId: 'acme', principalId: 'alice', asOf: mergeTime - 1, query: 'Acme Vietnam' });
  assert.ok(beforeMerge.items.some((x) => x.entityId === b.entityId));

  // Dismiss cosPair and verify re-scan does not re-create it
  const dismissed = e.resolveEntityDuplicate({
    scopeId: 'acme', principalId: 'alice', proposalId: cosPair.proposalId, choice: 'dismiss',
  });
  assert.equal(dismissed.status, 'dismissed');

  const rescan = e.scanEntityDuplicates({ scopeId: 'acme', principalId: 'alice' });
  assert.equal(rescan.proposals.length, 0);

  // Audit trail recorded merge and dismiss
  const audits = e.listAudit({ scopeId: 'acme', principalId: 'owner', limit: 20 }).items;
  assert.ok(audits.some((x) => x.action === 'kg.dedup.merge' && x.target === vnPair.proposalId));
  assert.ok(audits.some((x) => x.action === 'kg.dedup.dismiss' && x.target === cosPair.proposalId));
});

// =====================================================================
// 4. Extended Versioned Facts & Zero-Plaintext Verification
// =====================================================================

test('kg_versioning: extended facts enforce cardinality, verification/authority hierarchy, expiry, source erasure, and zero plaintext', async () => {
  const clock = fakeClock(Date.parse('2026-07-01T00:00:00Z'));
  const e = makeKgEngine({ now: clock });

  // A. cardinality: 'many' allows multiple active values without dispute
  const s1 = e.recordExtendedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Nguyễn Minh', predicate: 'kỹ năng',
    value: 'Node.js', cardinality: 'many', verification: 'confirmed', sourceRefs: ['src-cv-1'],
  });
  const s2 = e.recordExtendedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Nguyễn Minh', predicate: 'kỹ năng',
    value: 'SQLite', cardinality: 'many', verification: 'inferred', authorityRank: 2, sourceRefs: ['src-cv-1', 'src-review-2'],
  });
  const s3 = e.recordExtendedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Nguyễn Minh', predicate: 'kỹ năng',
    value: 'Node.js', cardinality: 'many', verification: 'inferred', authorityRank: 2, sourceRefs: ['src-cv-1'],
  });
  assert.equal(s1.verdict, 'append');
  assert.equal(s2.verdict, 'append');
  assert.equal(s3.verdict, 'skip');

  const skills = e.listExtendedFacts({ scopeId: 'acme', principalId: 'alice', subject: 'nguyen minh', predicate: 'ky nang' }).items;
  assert.deepEqual(skills.map((x) => x.value).sort(), ['Node.js', 'SQLite']);

  // B. cardinality: 'one' enforces authority + verification hierarchy
  const p1 = e.recordExtendedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Nước mắm loại 1', predicate: 'giá niêm yết',
    value: '285.000đ', cardinality: 'one', verification: 'confirmed', authorityRank: 'member_confirmed',
    sourceRefs: ['src-price-q2'],
  });
  assert.equal(p1.verdict, 'append');

  // Same authority (3), lower verification ('inferred' < 'confirmed') -> dispute (010)
  const lowerVer = await caught(() => e.recordExtendedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Nước mắm loại 1', predicate: 'giá niêm yết',
    value: '270.000đ', cardinality: 'one', verification: 'inferred', authorityRank: 'member_confirmed',
    sourceRefs: ['src-guess'],
  }));
  assert.equal(lowerVer.code, code(10));
  assert.equal(lowerVer.status, 409);

  // Same authority (3), higher verification ('explicit' > 'confirmed') -> supersede
  const higherVer = e.recordExtendedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Nước mắm loại 1', predicate: 'giá niêm yết',
    value: '290.000đ', cardinality: 'one', verification: 'explicit', authorityRank: 'member_confirmed',
    sourceRefs: ['src-price-q3'],
  });
  assert.equal(higherVer.verdict, 'supersede');

  // Higher authority (owner_explicit = 4) supersedes member_confirmed (3)
  const ownerFact = e.recordExtendedFact({
    scopeId: 'acme', principalId: 'owner', subject: 'Nước mắm loại 1', predicate: 'giá niêm yết',
    value: '295.000đ', cardinality: 'one', verification: 'explicit', authorityRank: 'owner_explicit',
    sourceRefs: ['src-owner-directive'],
  });
  assert.equal(ownerFact.verdict, 'supersede');
  const activePrices = e.listExtendedFacts({ scopeId: 'acme', principalId: 'alice', subject: 'Nước mắm loại 1', predicate: 'giá niêm yết' }).items;
  assert.deepEqual(activePrices.map((x) => x.value), ['295.000đ']);

  // C. expiresAt <= now auto-hides expired facts
  const expTime = clock() + 10_000;
  e.recordExtendedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Chiến dịch Hè', predicate: 'khuyến mãi',
    value: 'Giảm 15%', cardinality: 'one', verification: 'confirmed',
    expiresAt: expTime, sourceRefs: ['src-promo'],
  });
  assert.equal(
    e.listExtendedFacts({ scopeId: 'acme', principalId: 'alice', subject: 'Chiến dịch Hè', predicate: 'khuyến mãi' }).items.length,
    1,
  );
  clock.set(expTime); // expiresAt <= now
  assert.equal(
    e.listExtendedFacts({ scopeId: 'acme', principalId: 'alice', subject: 'Chiến dịch Hè', predicate: 'khuyến mãi' }).items.length,
    0,
    'expired fact must be auto-hidden when expiresAt <= now',
  );

  // D. eraseExtendedFactsBySource removes facts exclusively dependent on retracted source, preserves multi-source facts
  const erased1 = e.eraseExtendedFactsBySource('acme', 'src-cv-1');
  assert.equal(erased1.erased, 1, 'Node.js depended exclusively on src-cv-1');
  assert.equal(erased1.updated, 1, 'SQLite still backed by src-review-2');
  const remainingSkills = e.listExtendedFacts({ scopeId: 'acme', principalId: 'alice', subject: 'Nguyễn Minh', predicate: 'kỹ năng' }).items;
  assert.deepEqual(remainingSkills.map((x) => x.value), ['SQLite']);
  assert.deepEqual(remainingSkills[0].sourceRefs, ['src-review-2']);

  const erased2 = e.eraseExtendedFactsBySource('acme', 'src-review-2');
  assert.equal(erased2.erased, 1);
  assert.equal(
    e.listExtendedFacts({ scopeId: 'acme', principalId: 'alice', subject: 'Nguyễn Minh', predicate: 'kỹ năng' }).items.length,
    0,
  );

  // E. Zero-plaintext verification across all KG & fact SQLite tables
  e.upsertEntityVersion({
    scopeId: 'acme', principalId: 'alice', externalKey: 'secret-client-007',
    name: 'Tập đoàn Hải Dương', entityType: 'vip_partner',
    attributes: { note: 'Hợp đồng độc quyền Miền Trung' },
  });
  const sensitiveNeedles = [
    'Nguyễn Minh', 'Node.js', 'SQLite', 'Nước mắm', '285.000', '290.000', '295.000',
    'Chiến dịch Hè', 'Giảm 15%', 'Tập đoàn Hải Dương', 'vip_partner', 'secret-client-007',
    'Hợp đồng độc quyền', 'src-owner-directive',
  ];
  for (const table of ['kg_entities', 'kg_entity_relations', 'kg_dedup_proposals', 'versioned_facts', 'governance_audit']) {
    const dump = JSON.stringify(e.db.prepare(`SELECT * FROM ${table}`).all());
    for (const needle of sensitiveNeedles) {
      assert.equal(dump.includes(needle), false, `plaintext "${needle}" must not appear in SQLite table ${table}`);
    }
  }
});

test('edge cases: PDF maxPages cap, corrupt PDF failure, cross-scope KG isolation, authority ceiling & aliases', async () => {
  // PDF maxPages cap and corrupt PDF
  const fivePagePdf = buildPdf([
    'BT (Page One) Tj ET',
    'BT (Page Two) Tj ET',
    'BT (Page Three) Tj ET',
    'BT (Page Four) Tj ET',
    'BT (Page Five) Tj ET',
  ], { compress: true });
  const cappedPdf = extractDocument(fivePagePdf, { filename: 'deck.pdf', maxPages: 2 });
  assert.equal(cappedPdf.status, 'indexed');
  assert.equal(cappedPdf.truncated, true);
  assert.equal(cappedPdf.passages.length, 2);
  assert.deepEqual(cappedPdf.passages.map((p) => p.location.page), [1, 2]);

  const corruptPdf = extractDocument(Buffer.from('NOT A REAL PDF FILE'), { filename: 'broken.pdf' });
  assert.equal(corruptPdf.status, 'extract_failed');
  assert.equal(corruptPdf.format, 'pdf');
  assert.equal(corruptPdf.needsOcr, false);
  assert.ok(corruptPdf.error);

  // Cross-scope KG relation denial, authority ceiling, and alias methods
  const clock = fakeClock(Date.parse('2026-08-01T00:00:00Z'));
  const e = makeKgEngine({
    now: clock,
    grants: {
      acme: { alice: 'rw', carol: 'r' },
      other: { bob: 'rw', alice: 'rw' },
    },
  });
  const entA = e.upsertEntityVersion({ scopeId: 'acme', principalId: 'alice', externalKey: 'k1', name: 'Kho Hà Nội' });
  const entB = e.upsertEntityVersion({ scopeId: 'other', principalId: 'bob', externalKey: 'k2', name: 'Kho Đà Nẵng' });

  const crossRelErr = await caught(() => e.addEntityRelation({
    scopeId: 'acme', principalId: 'alice', fromEntityId: entA.entityId, toEntityId: entB.entityId, relation: 'ships_to',
  }));
  assert.equal(crossRelErr.code, 'NOT_FOUND');

  // Non-owner cannot claim owner_explicit authorityRank=4
  const ceilErr = await caught(() => e.recordVersionedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Kho Hà Nội', predicate: 'trạng thái',
    value: 'Hoạt động', authorityRank: 'owner_explicit',
  }));
  assert.equal(ceilErr.code, code(9));

  // Purity gate blocks PII in extended facts
  const piiFactErr = await caught(() => e.recordVersionedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Kho Hà Nội', predicate: 'liên hệ',
    value: '0912345678',
  }));
  assert.equal(piiFactErr.code, code(1));

  // Object-form eraseFactsBySourceRef enforces ACL and scope isolation
  e.recordVersionedFact({
    scopeId: 'acme', principalId: 'alice', subject: 'Kho Hà Nội', predicate: 'kênh',
    value: 'ext-101', cardinality: 'many', sourceRefs: ['shared-src-id'],
  });
  e.recordVersionedFact({
    scopeId: 'other', principalId: 'bob', subject: 'Kho Đà Nẵng', predicate: 'kênh',
    value: 'ext-202', cardinality: 'many', sourceRefs: ['shared-src-id'],
  });
  const roEraseErr = await caught(() => e.eraseFactsBySourceRef({
    scopeId: 'acme', sourceId: 'shared-src-id', principalId: 'carol',
  }));
  assert.equal(roEraseErr.code, code(4));

  const erasedAcme = e.eraseFactsBySourceRef({
    scopeId: 'acme', sourceId: 'shared-src-id', principalId: 'alice',
  });
  assert.equal(erasedAcme.erased, 1);
  // Scope 'other' must remain untouched
  assert.equal(
    e.listExtendedFacts({ scopeId: 'other', principalId: 'bob', subject: 'Kho Đà Nẵng', predicate: 'kênh' }).items.length,
    1,
  );
});
