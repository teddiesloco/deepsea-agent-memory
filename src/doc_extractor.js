// Structured text extraction with no external libraries (DOCX/XLSX/PPTX/PDF/HTML/MD/TXT).
// Node stdlib only (node:zlib, Buffer), with size limits, zip-bomb protection and detection of PDFs without a text layer.
import { inflateRawSync, inflateSync } from 'node:zlib';
import { crc32 } from './zip.js';

export const EXTRACTOR_LIMITS = Object.freeze({
  maxInputBytes: 50 * 1024 * 1024,
  maxExtractedChars: 2_000_000,
  maxSheets: 50,
  maxRowsPerSheet: 5000,
  maxPages: 500,
});

const MAX_TAG_COUNT = 200_000;

function isTagBoundary(ch) {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function findCloseTag(lower, tagLower, fromIdx) {
  const closePrefix = `</${tagLower}`;
  let searchFrom = fromIdx;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(closePrefix, searchFrom);
    if (idx < 0) return null;
    let p = idx + closePrefix.length;
    while (p < lower.length && (lower[p] === ' ' || lower[p] === '\t' || lower[p] === '\n' || lower[p] === '\r')) p += 1;
    if (lower[p] === '>') return { start: idx, end: p + 1 };
    searchFrom = idx + closePrefix.length;
  }
  return null;
}

/** Linear-time XML/HTML tag pair scanner using indexOf; stops immediately if a tag has no closing match. */
function scanTagPairs(xml, tagName, { maxTags = MAX_TAG_COUNT, includeSelfClosing = false } = {}) {
  const tagLower = tagName.toLowerCase();
  const openPrefix = `<${tagLower}`;
  const lower = xml.toLowerCase();
  const out = [];
  let pos = 0;
  let scanned = 0;
  while (pos < xml.length && scanned < maxTags) {
    const idx = lower.indexOf(openPrefix, pos);
    if (idx < 0) break;
    const afterName = idx + openPrefix.length;
    if (!isTagBoundary(lower[afterName])) {
      pos = afterName;
      continue;
    }
    scanned += 1;
    const gt = xml.indexOf('>', afterName);
    if (gt < 0) break;
    const selfClose = gt > afterName && xml[gt - 1] === '/';
    const attrs = xml.slice(afterName, selfClose ? gt - 1 : gt);
    if (selfClose) {
      if (includeSelfClosing) out.push({ attrs, body: null, full: xml.slice(idx, gt + 1), start: idx, end: gt + 1 });
      pos = gt + 1;
      continue;
    }
    const close = findCloseTag(lower, tagLower, gt + 1);
    if (!close) break;
    out.push({ attrs, body: xml.slice(gt + 1, close.start), full: xml.slice(idx, close.end), start: idx, end: close.end });
    pos = close.end;
  }
  return out;
}

function stripPairedBlocks(src, tagNames, { stripUnclosedToEnd = false, maxTags = MAX_TAG_COUNT } = {}) {
  const lower = src.toLowerCase();
  const tagSet = new Set(tagNames.map((t) => t.toLowerCase()));
  const unclosedTags = new Set();
  const parts = [];
  let lastPos = 0;
  let pos = 0;
  let scanned = 0;

  while (pos < src.length && scanned < maxTags) {
    const lt = lower.indexOf('<', pos);
    if (lt < 0) break;
    let endName = lt + 1;
    while (endName < lower.length && !isTagBoundary(lower[endName]) && lower[endName] !== '<') endName += 1;
    const name = lower.slice(lt + 1, endName);
    if (!tagSet.has(name) || unclosedTags.has(name)) {
      pos = lt + 1;
      continue;
    }
    scanned += 1;
    const gt = src.indexOf('>', endName);
    if (gt < 0) {
      if (stripUnclosedToEnd) {
        parts.push(src.slice(lastPos, lt));
        lastPos = src.length;
      }
      break;
    }
    if (src[gt - 1] === '/') {
      parts.push(src.slice(lastPos, lt));
      lastPos = gt + 1;
      pos = gt + 1;
      continue;
    }
    const close = findCloseTag(lower, name, gt + 1);
    if (!close) {
      if (stripUnclosedToEnd) {
        parts.push(src.slice(lastPos, lt));
        lastPos = src.length;
        break;
      }
      unclosedTags.add(name);
      pos = gt + 1;
      continue;
    }
    parts.push(src.slice(lastPos, lt));
    lastPos = close.end;
    pos = close.end;
  }
  if (lastPos < src.length) parts.push(src.slice(lastPos));
  return parts.join('');
}

function stripHtmlComments(src, maxTags = MAX_TAG_COUNT) {
  const parts = [];
  let lastPos = 0;
  let pos = 0;
  let scanned = 0;
  while (pos < src.length && scanned < maxTags) {
    const open = src.indexOf('<!--', pos);
    if (open < 0) break;
    scanned += 1;
    const close = src.indexOf('-->', open + 4);
    if (close < 0) break;
    parts.push(src.slice(lastPos, open));
    lastPos = close + 3;
    pos = close + 3;
  }
  if (lastPos < src.length) parts.push(src.slice(lastPos));
  return parts.join('');
}

function scanDelimitedBlocks(src, openTok, closeTok, maxBlocks = MAX_TAG_COUNT) {
  const out = [];
  let pos = 0;
  let count = 0;
  while (pos < src.length && count < maxBlocks) {
    const start = src.indexOf(openTok, pos);
    if (start < 0) break;
    const bodyStart = start + openTok.length;
    const end = src.indexOf(closeTok, bodyStart);
    if (end < 0) break;
    out.push(src.slice(bodyStart, end));
    pos = end + closeTok.length;
    count += 1;
  }
  return out;
}

const ZIP_DEFAULTS = Object.freeze({
  maxEntries: 2048,
  maxEntryBytes: 20 * 1024 * 1024,
  maxTotalBytes: EXTRACTOR_LIMITS.maxInputBytes,
  maxCompressionRatio: 100,
  minRatioCheckBytes: 256 * 1024,
});

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  times: '\u00d7',
  divide: '\u00f7',
});

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === 'string') return Buffer.from(input, 'utf8');
  return null;
}

function decodeEntities(text) {
  return String(text ?? '').replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z][a-zA-Z0-9]*));/g, (m, hex, dec, named) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) return String.fromCodePoint(cp);
      return m;
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) return String.fromCodePoint(cp);
      return m;
    }
    const low = named.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, low) ? NAMED_ENTITIES[low] : m;
  });
}

function cleanLineSpaces(s) {
  return String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function checkBombRatio(uncompLen, compLen, maxCompressionRatio, minRatioCheckBytes) {
  if (uncompLen > minRatioCheckBytes) {
    if (compLen === 0 || uncompLen / compLen > maxCompressionRatio) {
      throw new Error(`ZIP entry rejected by zip-bomb compression ratio limit (${maxCompressionRatio}x)`);
    }
  }
}

/**
 * Pure-Node ZIP reader (EOCD + Central Directory), supports method 0 (store) and 8 (deflate),
 * blocks zip bombs with limits on inflated size and compression ratio.
 */
export function readZipEntries(buffer, opts = {}) {
  const buf = toBuffer(buffer);
  if (!buf || buf.length < 22) throw new Error('Invalid ZIP buffer: too short');

  const maxInputBytes = opts.maxInputBytes ?? EXTRACTOR_LIMITS.maxInputBytes;
  const maxEntries = opts.maxEntries ?? ZIP_DEFAULTS.maxEntries;
  const maxEntryBytes = opts.maxEntryBytes ?? ZIP_DEFAULTS.maxEntryBytes;
  const maxTotalBytes = opts.maxTotalBytes ?? ZIP_DEFAULTS.maxTotalBytes;
  const maxCompressionRatio = opts.maxCompressionRatio ?? ZIP_DEFAULTS.maxCompressionRatio;
  const minRatioCheckBytes = opts.minRatioCheckBytes ?? ZIP_DEFAULTS.minRatioCheckBytes;

  if (buf.length > maxInputBytes) {
    throw new Error(`ZIP input size ${buf.length} exceeds limit ${maxInputBytes}`);
  }

  // Find End of Central Directory (0x06054b50) from the end of the buffer (up to 65535 bytes of comment).
  const minEocd = Math.max(0, buf.length - 22 - 65535);
  let eocdPos = -1;
  for (let pos = buf.length - 22; pos >= minEocd; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdPos = pos;
        break;
      }
    }
  }
  if (eocdPos < 0) throw new Error('Invalid ZIP archive: End of Central Directory not found');

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives exceed supported bounds');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP entry count ${totalEntries} exceeds limit ${maxEntries}`);
  }
  const cdEnd = cdOffset + cdSize;
  if (cdOffset > eocdPos || cdEnd > eocdPos) {
    throw new Error('Invalid ZIP central directory bounds');
  }

  const entries = [];
  let totalUncompressed = 0;
  let p = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (p + 46 > cdEnd || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory entry header');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);

    const nextP = p + 46 + nameLen + extraLen + commentLen;
    if (nextP > cdEnd) throw new Error('Truncated ZIP central directory entry');
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    p = nextP;

    if (flags & 0x0001) throw new Error(`Encrypted ZIP entry is not supported: ${name}`);
    if (uncompSize > maxEntryBytes) {
      throw new Error(`ZIP entry "${name}" uncompressed size ${uncompSize} exceeds limit ${maxEntryBytes}`);
    }
    if (totalUncompressed + uncompSize > maxTotalBytes) {
      throw new Error(`ZIP total uncompressed size exceeds limit ${maxTotalBytes}`);
    }
    if (method === 8) {
      checkBombRatio(uncompSize, compSize, maxCompressionRatio, minRatioCheckBytes);
    }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for "${name}"`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error(`Truncated ZIP entry payload for "${name}"`);

    const compressed = buf.subarray(dataStart, dataEnd);
    const remainingBudget = Math.max(0, maxTotalBytes - totalUncompressed);
    const entryCap = Math.min(maxEntryBytes, remainingBudget);

    let data;
    if (method === 0) {
      if (compressed.length > entryCap) {
        throw new Error(`ZIP stored entry "${name}" exceeds size limit ${entryCap}`);
      }
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: entryCap });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /buffer/i.test(String(err?.message))) {
          throw new Error(`ZIP entry "${name}" exceeded uncompressed output limit ${entryCap} (zip-bomb guard)`);
        }
        throw new Error(`Failed to inflate ZIP entry "${name}": ${err.message}`);
      }
      checkBombRatio(data.length, compressed.length, maxCompressionRatio, minRatioCheckBytes);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${name}"`);
    }

    totalUncompressed += data.length;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(`ZIP total uncompressed size exceeds limit ${maxTotalBytes}`);
    }

    entries.push({
      name,
      data,
      method,
      compressedSize: compSize,
      uncompressedSize: data.length,
      crcOk: crc32(data) === crc,
    });
  }

  return entries;
}

// ---- Format detection ----

const EXT_MAP = Object.freeze({
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
  pdf: 'pdf',
  html: 'html',
  htm: 'html',
  md: 'md',
  markdown: 'md',
  txt: 'txt',
  csv: 'txt',
  tsv: 'txt',
  log: 'txt',
});

function formatFromFilename(filename) {
  const m = String(filename ?? '').trim().toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? (EXT_MAP[m[1]] || null) : null;
}

function formatFromMime(mimeType) {
  const mime = String(mimeType ?? '').trim().toLowerCase().split(';')[0].trim();
  if (!mime) return null;
  if (mime.includes('wordprocessingml')) return 'docx';
  if (mime.includes('spreadsheetml')) return 'xlsx';
  if (mime.includes('presentationml')) return 'pptx';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'md';
  if (mime.startsWith('text/')) return 'txt';
  return null;
}

function isPdfMagic(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

function isZipMagic(buf) {
  if (buf.length < 4) return false;
  const sig = buf.readUInt32LE(0);
  return sig === 0x04034b50 || sig === 0x06054b50;
}

function detectFormat(buf, filename, mimeType) {
  const byExt = formatFromFilename(filename);
  const byMime = formatFromMime(mimeType);
  if (byExt) return byExt;
  if (byMime) return byMime;
  if (isPdfMagic(buf)) return 'pdf';
  if (isZipMagic(buf)) return 'zip';
  const sample = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8').trimStart();
  if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(sample) || /<(?:h[1-6]|div|p|script|style|table)\b[^>]*>/i.test(sample)) {
    return 'html';
  }
  if (/^#{1,6}\s+\S/m.test(sample)) return 'md';
  return 'txt';
}

function detectOfficeFormatFromEntries(entryMap) {
  if (entryMap.has('word/document.xml')) return 'docx';
  for (const name of entryMap.keys()) {
    if (name === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) return 'xlsx';
    if (name === 'ppt/presentation.xml' || /^ppt\/slides\/slide\d+\.xml$/i.test(name)) return 'pptx';
  }
  return null;
}

// ---- DOCX extraction ----

function extractDocxParagraph(paraXml) {
  const styleMatch = paraXml.match(/<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/i);
  const styleVal = styleMatch ? styleMatch[1] : '';
  const isHeading = /^(?:heading\s*[1-6]|title|subtitle|tieu\s*de)/i.test(styleVal);
  const hasPageBreak = /<w:br\b[^>]*\bw:type=["']page["']/i.test(paraXml) || /<w:lastRenderedPageBreak\b/i.test(paraXml);
  const pageBreakPos = hasPageBreak
    ? paraXml.search(/<w:br\b[^>]*\bw:type=["']page["']|<w:lastRenderedPageBreak\b/i)
    : -1;
  const firstTextPos = paraXml.search(/<w:t(?:\s[^>]*)?>/i);
  const pageBreakBeforeText = hasPageBreak && (firstTextPos < 0 || pageBreakPos < firstTextPos);

  const pieces = [];
  const lower = paraXml.toLowerCase();
  let pos = 0;
  let noMoreTextClose = false;
  let scanned = 0;
  while (pos < paraXml.length && scanned < MAX_TAG_COUNT) {
    const idx = lower.indexOf('<w:', pos);
    if (idx < 0) break;
    scanned += 1;
    const afterPrefix = idx + 3;
    const gt = paraXml.indexOf('>', afterPrefix);
    if (gt < 0) break;
    const nextCh = lower[afterPrefix];
    if (nextCh === 't' && isTagBoundary(lower[afterPrefix + 1])) {
      if (paraXml[gt - 1] === '/' || noMoreTextClose) {
        pos = gt + 1;
        continue;
      }
      const close = findCloseTag(lower, 'w:t', gt + 1);
      if (!close) {
        noMoreTextClose = true;
        pos = gt + 1;
        continue;
      }
      pieces.push(decodeEntities(paraXml.slice(gt + 1, close.start)));
      pos = close.end;
      continue;
    }
    let kind = null;
    let attrStart = afterPrefix;
    if (lower.startsWith('tab', afterPrefix) && isTagBoundary(lower[afterPrefix + 3])) {
      kind = 'tab';
      attrStart = afterPrefix + 3;
    } else if (lower.startsWith('br', afterPrefix) && isTagBoundary(lower[afterPrefix + 2])) {
      kind = 'br';
      attrStart = afterPrefix + 2;
    } else if (lower.startsWith('cr', afterPrefix) && isTagBoundary(lower[afterPrefix + 2])) {
      kind = 'cr';
      attrStart = afterPrefix + 2;
    }
    if (kind) {
      const attrs = paraXml.slice(attrStart, paraXml[gt - 1] === '/' ? gt - 1 : gt);
      if (kind === 'tab') pieces.push('\t');
      else if (kind === 'br' && /\bw:type=["']page["']/i.test(attrs)) pieces.push('');
      else pieces.push('\n');
    }
    pos = gt + 1;
  }
  const text = pieces.join('').replace(/[ \t]+\n/g, '\n').trim();
  return { text, isHeading, hasPageBreak, pageBreakBeforeText };
}

function extractDocxTable(tblXml) {
  const rows = [];
  for (const tr of scanTagPairs(tblXml, 'w:tr')) {
    const cells = [];
    for (const tc of scanTagPairs(tr.body, 'w:tc')) {
      const cellParas = [];
      for (const p of scanTagPairs(tc.body, 'w:p')) {
        const { text } = extractDocxParagraph(p.full);
        if (text) cellParas.push(text);
      }
      cells.push(cellParas.join(' '));
    }
    const line = cells.join(' | ').trim();
    if (line) rows.push(line);
  }
  return rows.join('\n');
}

function scanDocxTopLevelBlocks(bodyXml) {
  const blocks = [];
  const tagRe = /<(\/?)w:(tbl|p)(?=[\s/>])[^>]*>/gi;
  let tblDepth = 0;
  let tblStart = -1;
  let pStart = -1;

  for (const m of bodyXml.matchAll(tagRe)) {
    const full = m[0];
    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const isSelfClose = full.endsWith('/>');
    const idx = m.index;
    const end = idx + full.length;

    if (tag === 'tbl') {
      if (isSelfClose) continue;
      if (!isClose) {
        if (tblDepth === 0) tblStart = idx;
        tblDepth += 1;
      } else if (tblDepth > 0) {
        tblDepth -= 1;
        if (tblDepth === 0 && tblStart >= 0) {
          blocks.push({ kind: 'tbl', xml: bodyXml.slice(tblStart, end) });
          tblStart = -1;
        }
      }
    } else if (tag === 'p' && tblDepth === 0) {
      if (isSelfClose) continue;
      if (!isClose && pStart < 0) {
        pStart = idx;
      } else if (isClose && pStart >= 0) {
        blocks.push({ kind: 'p', xml: bodyXml.slice(pStart, end) });
        pStart = -1;
      }
    }
  }
  return blocks;
}

function extractDocx(entryMap, { maxPages }) {
  const raw = entryMap.get('word/document.xml');
  if (!raw) throw new Error('DOCX missing word/document.xml');
  const xml = raw.toString('utf8');
  const bodies = scanTagPairs(xml, 'w:body', { maxTags: 1 });
  const bodyXml = bodies.length > 0 ? bodies[0].body : xml;

  const blocks = scanDocxTopLevelBlocks(bodyXml);
  const passages = [];
  let page = 1;
  let currentHeading = null;
  let currentLines = [];
  let truncated = false;

  const flush = () => {
    const text = cleanLineSpaces(currentLines.join('\n'));
    if (text) {
      const location = currentHeading ? { page, heading: currentHeading } : { page };
      passages.push({ location, text });
    }
    currentLines = [];
  };

  for (const blk of blocks) {
    if (page > maxPages) {
      truncated = true;
      break;
    }
    if (blk.kind === 'tbl') {
      const tableText = extractDocxTable(blk.xml);
      if (tableText) currentLines.push(tableText);
      continue;
    }
    const { text, isHeading, hasPageBreak, pageBreakBeforeText } = extractDocxParagraph(blk.xml);
    if (hasPageBreak && pageBreakBeforeText) {
      flush();
      page += 1;
      if (page > maxPages) {
        truncated = true;
        break;
      }
    }
    if (isHeading && text) {
      flush();
      currentHeading = text;
      currentLines.push(text);
    } else if (text) {
      currentLines.push(text);
    }
    if (hasPageBreak && !pageBreakBeforeText) {
      flush();
      page += 1;
      if (page > maxPages) {
        truncated = true;
        break;
      }
    }
  }
  flush();

  return { passages, truncated };
}

// ---- XLSX extraction ----

function parseSharedStrings(xml) {
  const list = [];
  for (const si of scanTagPairs(xml, 'si')) {
    const cleaned = stripPairedBlocks(si.body, ['rPh']);
    const parts = [];
    for (const t of scanTagPairs(cleaned, 't')) {
      parts.push(decodeEntities(t.body));
    }
    list.push(parts.join(''));
  }
  return list;
}

function resolveWorkbookSheets(entryMap) {
  const wbRaw = entryMap.get('xl/workbook.xml');
  const relsRaw = entryMap.get('xl/_rels/workbook.xml.rels');
  const relMap = new Map();
  if (relsRaw) {
    const relsXml = relsRaw.toString('utf8');
    for (const m of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/gi)) {
      const attrs = m[1];
      const idM = attrs.match(/\bId=["']([^"']+)["']/i);
      const targetM = attrs.match(/\bTarget=["']([^"']+)["']/i);
      if (idM && targetM) {
        let target = targetM[1].replace(/\\/g, '/').replace(/^\/+/, '').replace(/^(?:\.\/)+/, '');
        if (!target.startsWith('xl/')) target = `xl/${target}`;
        relMap.set(idM[1], target);
      }
    }
  }

  const ordered = [];
  if (wbRaw) {
    const wbXml = wbRaw.toString('utf8');
    let idx = 0;
    for (const m of wbXml.matchAll(/<sheet\b([^>]+)\/?>/gi)) {
      const attrs = m[1];
      const nameM = attrs.match(/\bname=["']([^"']+)["']/i);
      const ridM = attrs.match(/\br:id=["']([^"']+)["']/i);
      idx += 1;
      const target = (ridM && relMap.get(ridM[1])) || `xl/worksheets/sheet${idx}.xml`;
      if (entryMap.has(target)) {
        ordered.push({
          sheetIndex: idx,
          sheetName: nameM ? decodeEntities(nameM[1]) : `Sheet${idx}`,
          entryName: target,
        });
      }
    }
  }

  if (ordered.length > 0) return ordered;

  const fallback = [];
  for (const name of entryMap.keys()) {
    const m = name.match(/^xl\/worksheets\/sheet(\d+)\.xml$/i);
    if (m) fallback.push({ num: Number(m[1]), entryName: name });
  }
  fallback.sort((a, b) => a.num - b.num);
  return fallback.map((s) => ({
    sheetIndex: s.num,
    sheetName: `Sheet${s.num}`,
    entryName: s.entryName,
  }));
}

function extractXlsx(entryMap, { maxSheets, maxRowsPerSheet }) {
  const sheets = resolveWorkbookSheets(entryMap);
  if (sheets.length === 0) throw new Error('XLSX missing worksheets');

  const sstRaw = entryMap.get('xl/sharedStrings.xml');
  const sharedStrings = sstRaw ? parseSharedStrings(sstRaw.toString('utf8')) : [];

  const passages = [];
  let truncated = false;
  const sheetCap = Math.min(sheets.length, maxSheets);
  if (sheets.length > maxSheets) truncated = true;

  for (let i = 0; i < sheetCap; i += 1) {
    const { sheetIndex, sheetName, entryName } = sheets[i];
    const sheetXml = entryMap.get(entryName).toString('utf8');
    const rowLines = [];
    let rowCount = 0;

    for (const rm of scanTagPairs(sheetXml, 'row', { maxTags: maxRowsPerSheet + 1 })) {
      rowCount += 1;
      if (rowCount > maxRowsPerSheet) {
        truncated = true;
        break;
      }
      const cells = [];
      for (const cm of scanTagPairs(rm.body, 'c', { includeSelfClosing: true })) {
        const attrs = cm.attrs || '';
        const body = cm.body || '';
        if (!body) continue;
        const typeM = attrs.match(/\bt=["']([^"']+)["']/i);
        const type = typeM ? typeM[1] : '';
        let val = '';
        if (type === 's') {
          const vm = scanTagPairs(body, 'v', { maxTags: 1 })[0];
          if (vm) {
            const idx = Number(vm.body.trim());
            val = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
          }
        } else if (type === 'inlineStr') {
          const parts = [];
          for (const tm of scanTagPairs(body, 't')) {
            parts.push(decodeEntities(tm.body));
          }
          val = parts.join('');
        } else if (type === 'b') {
          const vm = scanTagPairs(body, 'v', { maxTags: 1 })[0];
          val = vm && vm.body.trim() === '1' ? 'TRUE' : 'FALSE';
        } else {
          const vm = scanTagPairs(body, 'v', { maxTags: 1 })[0];
          if (vm) val = decodeEntities(vm.body);
        }
        const trimmed = val.trim();
        if (trimmed) cells.push(trimmed);
      }
      if (cells.length > 0) rowLines.push(cells.join('\t'));
    }

    const text = rowLines.join('\n').trim();
    if (text) {
      passages.push({
        location: { sheet: sheetIndex, sheetName },
        text,
      });
    }
  }

  return { passages, truncated };
}

// ---- PPTX extraction ----

function extractSlideText(xml) {
  let title = null;
  for (const sp of scanTagPairs(xml, 'p:sp')) {
    if (/<p:ph\b[^>]*\btype=["'](?:title|ctrTitle)["']/i.test(sp.body)) {
      const parts = [];
      for (const tm of scanTagPairs(sp.body, 'a:t')) {
        parts.push(decodeEntities(tm.body));
      }
      const t = parts.join('').trim();
      if (t) {
        title = t;
        break;
      }
    }
  }

  const lines = [];
  for (const pm of scanTagPairs(xml, 'a:p')) {
    const pieces = [];
    const body = pm.body;
    const lower = body.toLowerCase();
    let pos = 0;
    let noMoreAT = false;
    let scanned = 0;
    while (pos < body.length && scanned < MAX_TAG_COUNT) {
      const idx = lower.indexOf('<a:', pos);
      if (idx < 0) break;
      scanned += 1;
      const afterPrefix = idx + 3;
      const gt = body.indexOf('>', afterPrefix);
      if (gt < 0) break;
      if (lower[afterPrefix] === 't' && isTagBoundary(lower[afterPrefix + 1])) {
        if (body[gt - 1] === '/' || noMoreAT) {
          pos = gt + 1;
          continue;
        }
        const close = findCloseTag(lower, 'a:t', gt + 1);
        if (!close) {
          noMoreAT = true;
          pos = gt + 1;
          continue;
        }
        pieces.push(decodeEntities(body.slice(gt + 1, close.start)));
        pos = close.end;
        continue;
      }
      if (lower.startsWith('br', afterPrefix) && isTagBoundary(lower[afterPrefix + 2])) {
        pieces.push('\n');
      }
      pos = gt + 1;
    }
    const line = pieces.join('').trim();
    if (line) lines.push(line);
  }
  if (lines.length === 0) {
    const fallback = [];
    for (const tm of scanTagPairs(xml, 'a:t')) {
      const t = decodeEntities(tm.body).trim();
      if (t) fallback.push(t);
    }
    if (fallback.length > 0) lines.push(fallback.join(' '));
  }
  return { title, text: cleanLineSpaces(lines.join('\n')) };
}

function extractPptx(entryMap, { maxPages }) {
  const slides = [];
  for (const name of entryMap.keys()) {
    const m = name.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
    if (m) slides.push({ num: Number(m[1]), entryName: name });
  }
  if (slides.length === 0) throw new Error('PPTX missing slides');
  slides.sort((a, b) => a.num - b.num);

  let truncated = false;
  const cap = Math.min(slides.length, maxPages);
  if (slides.length > maxPages) truncated = true;

  const passages = [];
  for (let i = 0; i < cap; i += 1) {
    const { num, entryName } = slides[i];
    const { title, text } = extractSlideText(entryMap.get(entryName).toString('utf8'));
    if (text) {
      const location = title ? { slide: num, heading: title } : { slide: num };
      passages.push({ location, text });
    }
  }
  return { passages, truncated };
}

// ---- Basic PDF extraction (uncompressed text layer & FlateDecode) ----

function decodePdfBytes(rawBytes) {
  if (rawBytes.length >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < rawBytes.length; i += 2) {
      out += String.fromCharCode((rawBytes[i] << 8) | rawBytes[i + 1]);
    }
    return out;
  }
  const utf8 = rawBytes.toString('utf8');
  return utf8.includes('\ufffd') ? rawBytes.toString('latin1') : utf8;
}

function parsePdfLiteralString(src, startIdx) {
  const bytes = [];
  let depth = 1;
  let i = startIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src.charCodeAt(i);
    if (ch === 0x5c) { // backslash
      i += 1;
      if (i >= src.length) break;
      const esc = src.charCodeAt(i);
      if (esc === 0x6e) { bytes.push(0x0a); i += 1; }
      else if (esc === 0x72) { bytes.push(0x0d); i += 1; }
      else if (esc === 0x74) { bytes.push(0x09); i += 1; }
      else if (esc === 0x62) { bytes.push(0x08); i += 1; }
      else if (esc === 0x66) { bytes.push(0x0c); i += 1; }
      else if (esc === 0x0d) { i += src.charCodeAt(i + 1) === 0x0a ? 2 : 1; }
      else if (esc === 0x0a) { i += 1; }
      else if (esc >= 0x30 && esc <= 0x37) {
        let oct = src[i];
        i += 1;
        for (let k = 0; k < 2 && i < src.length; k += 1) {
          const c2 = src.charCodeAt(i);
          if (c2 >= 0x30 && c2 <= 0x37) { oct += src[i]; i += 1; } else break;
        }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(esc & 0xff);
        i += 1;
      }
    } else if (ch === 0x28) { // (
      depth += 1;
      bytes.push(ch);
      i += 1;
    } else if (ch === 0x29) { // )
      depth -= 1;
      if (depth > 0) bytes.push(ch);
      i += 1;
    } else {
      bytes.push(ch & 0xff);
      i += 1;
    }
  }
  return { text: decodePdfBytes(Buffer.from(bytes)), nextIdx: i };
}

function parsePdfHexString(src, startIdx, cmap) {
  const closeIdx = src.indexOf('>', startIdx + 1);
  if (closeIdx < 0) return { text: '', nextIdx: src.length };
  const hex = src.slice(startIdx + 1, closeIdx).replace(/\s+/g, '');
  const padded = hex.length % 2 === 1 ? `${hex}0` : hex;
  if (cmap && cmap.size > 0) {
    let out = '';
    let matched = false;
    const step = padded.length >= 4 && cmap.has(padded.slice(0, 4).toUpperCase()) ? 4 : 2;
    for (let i = 0; i < padded.length; i += step) {
      const key = padded.slice(i, i + step).toUpperCase();
      if (cmap.has(key)) {
        out += cmap.get(key);
        matched = true;
      } else {
        out += String.fromCharCode(parseInt(key, 16) || 0);
      }
    }
    if (matched) return { text: out, nextIdx: closeIdx + 1 };
  }
  const raw = Buffer.from(padded, 'hex');
  return { text: decodePdfBytes(raw), nextIdx: closeIdx + 1 };
}

function parseToUnicodeCMap(streamText, cmap) {
  if (!streamText.includes('beginbfchar') && !streamText.includes('beginbfrange')) return;
  for (const body of scanDelimitedBlocks(streamText, 'beginbfchar', 'endbfchar')) {
    for (const pair of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const srcHex = pair[1].toUpperCase();
      const dstBuf = Buffer.from(pair[2].length % 2 ? `${pair[2]}0` : pair[2], 'hex');
      let dst = '';
      if (dstBuf.length >= 2 && dstBuf.length % 2 === 0) {
        for (let i = 0; i < dstBuf.length; i += 2) dst += String.fromCharCode((dstBuf[i] << 8) | dstBuf[i + 1]);
      } else {
        dst = dstBuf.toString('latin1');
      }
      cmap.set(srcHex, dst);
    }
  }
  for (const body of scanDelimitedBlocks(streamText, 'beginbfrange', 'endbfrange')) {
    for (const rng of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const start = parseInt(rng[1], 16);
      const end = parseInt(rng[2], 16);
      const base = parseInt(rng[3], 16);
      const width = rng[1].length;
      if (end >= start && end - start <= 256) {
        for (let code = start; code <= end; code += 1) {
          cmap.set(code.toString(16).toUpperCase().padStart(width, '0'), String.fromCodePoint(base + (code - start)));
        }
      }
    }
  }
}

function extractTextFromPdfContentStream(contentStr, cmap) {
  const out = [];
  const operands = [];
  let inText = false;
  let lastTmY = null;
  let i = 0;
  const n = contentStr.length;

  while (i < n) {
    const ch = contentStr[i];
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    if (ch === '%') {
      const nl = contentStr.indexOf('\n', i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === '(') {
      const { text, nextIdx } = parsePdfLiteralString(contentStr, i);
      operands.push({ type: 'str', value: text });
      i = nextIdx;
      continue;
    }
    if (ch === '<') {
      if (contentStr[i + 1] === '<') {
        const endDict = contentStr.indexOf('>>', i + 2);
        i = endDict < 0 ? n : endDict + 2;
        continue;
      }
      const { text, nextIdx } = parsePdfHexString(contentStr, i, cmap);
      operands.push({ type: 'str', value: text });
      i = nextIdx;
      continue;
    }
    if (ch === '[') {
      const arr = [];
      i += 1;
      while (i < n) {
        const c2 = contentStr[i];
        if (c2 <= ' ') { i += 1; continue; }
        if (c2 === ']') { i += 1; break; }
        if (c2 === '(') {
          const { text, nextIdx } = parsePdfLiteralString(contentStr, i);
          arr.push({ type: 'str', value: text });
          i = nextIdx;
        } else if (c2 === '<' && contentStr[i + 1] !== '<') {
          const { text, nextIdx } = parsePdfHexString(contentStr, i, cmap);
          arr.push({ type: 'str', value: text });
          i = nextIdx;
        } else {
          let end = i;
          while (end < n && contentStr[end] > ' ' && !'[]()<>%'.includes(contentStr[end])) end += 1;
          const tok = contentStr.slice(i, end);
          const num = Number(tok);
          if (Number.isFinite(num)) arr.push({ type: 'num', value: num });
          i = end === i ? i + 1 : end;
        }
      }
      operands.push({ type: 'arr', value: arr });
      continue;
    }

    let end = i;
    while (end < n && contentStr[end] > ' ' && !'[]()<>%/'.includes(contentStr[end])) end += 1;
    if (end === i) {
      if (ch === '/') {
        end += 1;
        while (end < n && contentStr[end] > ' ' && !'[]()<>%/'.includes(contentStr[end])) end += 1;
        operands.push({ type: 'name', value: contentStr.slice(i, end) });
        i = end;
        continue;
      }
      i += 1;
      continue;
    }
    const token = contentStr.slice(i, end);
    i = end;

    const num = Number(token);
    if (Number.isFinite(num) && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
      operands.push({ type: 'num', value: num });
      continue;
    }

    // Handle PDF operators
    if (token === 'BT') {
      inText = true;
      lastTmY = null;
      operands.length = 0;
    } else if (token === 'ET') {
      if (out.length > 0 && !out[out.length - 1].endsWith('\n')) out.push('\n');
      inText = false;
      operands.length = 0;
    } else if (token === 'Tj' && (inText || operands.length > 0)) {
      const last = operands[operands.length - 1];
      if (last?.type === 'str') out.push(last.value);
      operands.length = 0;
    } else if (token === 'TJ' && (inText || operands.length > 0)) {
      const last = operands[operands.length - 1];
      if (last?.type === 'arr') {
        let seg = '';
        for (const item of last.value) {
          if (item.type === 'str') seg += item.value;
          else if (item.type === 'num' && item.value <= -120 && seg && !seg.endsWith(' ')) seg += ' ';
        }
        if (seg) out.push(seg);
      }
      operands.length = 0;
    } else if (token === "'" || token === '"') {
      const last = operands[operands.length - 1];
      if (last?.type === 'str') out.push(`\n${last.value}`);
      operands.length = 0;
    } else if (token === 'T*') {
      out.push('\n');
      operands.length = 0;
    } else if (token === 'Td' || token === 'TD') {
      const ty = operands.length >= 1 && operands[operands.length - 1].type === 'num' ? operands[operands.length - 1].value : 0;
      const tx = operands.length >= 2 && operands[operands.length - 2].type === 'num' ? operands[operands.length - 2].value : 0;
      if (out.length > 0) {
        if (Math.abs(ty) > 0.5) out.push('\n');
        else if (Math.abs(tx) > 0.5) out.push(' ');
      }
      operands.length = 0;
    } else if (token === 'Tm') {
      const fy = operands.length >= 6 && operands[operands.length - 1].type === 'num' ? operands[operands.length - 1].value : null;
      if (fy !== null && lastTmY !== null && Math.abs(fy - lastTmY) > 1 && out.length > 0) out.push('\n');
      if (fy !== null) lastTmY = fy;
      operands.length = 0;
    } else {
      operands.length = 0;
    }
  }

  return cleanLineSpaces(out.join(''));
}

function decompressPdfStream(rawSlice, dictText, maxOutputLength) {
  if (/\/(?:DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode)\b/i.test(dictText)) return null;
  if (/\/Subtype\s*\/Image\b/i.test(dictText)) return null;
  if (/\/Type\s*\/(?:XRef|ObjStm)\b/i.test(dictText)) return null;

  if (/\/FlateDecode\b|\/Fl\b/.test(dictText)) {
    try {
      return inflateSync(rawSlice, { maxOutputLength });
    } catch {
      try {
        return inflateRawSync(rawSlice, { maxOutputLength });
      } catch {
        return null;
      }
    }
  }
  return rawSlice;
}

function extractPdf(buf, { maxPages, maxExtractedChars }) {
  if (!isPdfMagic(buf)) throw new Error('Invalid PDF header');

  const latin = buf.toString('latin1');
  const objects = new Map();
  const pageContentsList = [];
  const standaloneStreams = [];
  const cmap = new Map();
  const streamCap = Math.min(20 * 1024 * 1024, Math.max(1024 * 1024, maxExtractedChars * 4));

  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let searchMinOffset = 0;
  for (const m of latin.matchAll(objRe)) {
    if (m.index < searchMinOffset) continue;
    const objNum = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const streamSearchWindow = latin.slice(bodyStart, Math.min(latin.length, bodyStart + 4096));
    const endObjQuick = streamSearchWindow.indexOf('endobj');
    const streamKwQuick = streamSearchWindow.search(/\bstream\r?\n/);

    let absEndObj = -1;
    let absStreamStart = -1;
    let absStreamEnd = -1;
    let dictText = '';

    if (streamKwQuick >= 0 && (endObjQuick < 0 || streamKwQuick < endObjQuick)) {
      dictText = streamSearchWindow.slice(0, streamKwQuick);
      const afterStream = streamSearchWindow.slice(streamKwQuick).match(/^stream\r?\n/);
      absStreamStart = bodyStart + streamKwQuick + afterStream[0].length;

      const lenMatch = dictText.match(/\/Length\s+(\d+)\b(?!\s+\d+\s+R)/);
      if (lenMatch) {
        const declaredLen = Number(lenMatch[1]);
        const candidateEnd = absStreamStart + declaredLen;
        if (declaredLen >= 0 && candidateEnd <= buf.length) {
          const tail = latin.slice(candidateEnd, Math.min(latin.length, candidateEnd + 32));
          if (/^\r?\n?endstream\b/.test(tail)) {
            absStreamEnd = candidateEnd;
            const endStreamAfter = candidateEnd + tail.indexOf('endstream') + 'endstream'.length;
            absEndObj = latin.indexOf('endobj', endStreamAfter);
          }
        }
      }
      if (absStreamEnd < 0) {
        const foundEndStream = latin.indexOf('endstream', absStreamStart);
        if (foundEndStream >= 0) {
          absStreamEnd = foundEndStream;
          while (absStreamEnd > absStreamStart && (buf[absStreamEnd - 1] === 0x0a || buf[absStreamEnd - 1] === 0x0d)) {
            absStreamEnd -= 1;
          }
          absEndObj = latin.indexOf('endobj', foundEndStream + 'endstream'.length);
        }
      }
    } else {
      absEndObj = latin.indexOf('endobj', bodyStart);
    }

    if (absEndObj < 0) continue;
    searchMinOffset = absEndObj + 'endobj'.length;
    const headerOrBody = absStreamStart >= 0 ? dictText : latin.slice(bodyStart, absEndObj);

    // Detect PDF pages (/Type /Page, excluding /Type /Pages)
    if (/\/Type\s*\/Page\b(?!s)/.test(headerOrBody)) {
      const refs = [];
      const arrM = headerOrBody.match(/\/Contents\s*\[([^\]]*)\]/);
      if (arrM) {
        for (const r of arrM[1].matchAll(/(\d+)\s+\d+\s+R/g)) refs.push(Number(r[1]));
      } else {
        const singleM = headerOrBody.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
        if (singleM) refs.push(Number(singleM[1]));
      }
      pageContentsList.push(refs);
    }

    if (absStreamStart >= 0 && absStreamEnd >= absStreamStart) {
      const decompressed = decompressPdfStream(buf.subarray(absStreamStart, absStreamEnd), dictText, streamCap);
      if (decompressed) {
        const textStr = decompressed.toString('latin1');
        if (textStr.includes('begincmap') || textStr.includes('beginbfchar')) {
          parseToUnicodeCMap(textStr, cmap);
        } else {
          objects.set(objNum, textStr);
          standaloneStreams.push(textStr);
        }
      }
    }
  }

  const passages = [];
  let truncated = false;

  if (pageContentsList.length > 0) {
    const cap = Math.min(pageContentsList.length, maxPages);
    if (pageContentsList.length > maxPages) truncated = true;
    for (let i = 0; i < cap; i += 1) {
      const refs = pageContentsList[i];
      const parts = [];
      for (const ref of refs) {
        const contentStr = objects.get(ref);
        if (!contentStr) continue;
        const extracted = extractTextFromPdfContentStream(contentStr, cmap);
        if (extracted) parts.push(extracted);
      }
      const pageText = cleanLineSpaces(parts.join('\n'));
      if (pageText) passages.push({ location: { page: i + 1 }, text: pageText });
    }
  } else {
    const cap = Math.min(standaloneStreams.length, maxPages);
    if (standaloneStreams.length > maxPages) truncated = true;
    for (let i = 0; i < cap; i += 1) {
      const pageText = extractTextFromPdfContentStream(standaloneStreams[i], cmap);
      if (pageText) passages.push({ location: { page: i + 1 }, text: pageText });
    }
  }

  return { passages, truncated };
}

// ---- HTML / MD / TXT extraction ----

const BLOCK_CLOSE_TAGS = new Set(['p', 'div', 'li', 'tr', 'section', 'article', 'blockquote', 'header', 'footer', 'main', 'aside', 'pre', 'dt', 'dd']);
const CELL_CLOSE_TAGS = new Set(['td', 'th']);

function stripHtmlTags(fragment) {
  const s = String(fragment ?? '');
  const parts = [];
  let lastPos = 0;
  let pos = 0;
  let scanned = 0;
  while (pos < s.length && scanned < MAX_TAG_COUNT) {
    const lt = s.indexOf('<', pos);
    if (lt < 0) break;
    const gt = s.indexOf('>', lt + 1);
    if (gt < 0) break;
    const inner = s.slice(lt + 1, gt);
    if (inner.length === 0) {
      pos = gt + 1;
      continue;
    }
    scanned += 1;
    parts.push(s.slice(lastPos, lt));
    const trimmed = inner.trim();
    if (trimmed.startsWith('/')) {
      const name = trimmed.slice(1).trim().toLowerCase();
      if (BLOCK_CLOSE_TAGS.has(name)) parts.push('\n');
      else if (CELL_CLOSE_TAGS.has(name)) parts.push('\t');
    } else {
      let endName = 0;
      while (endName < trimmed.length && !isTagBoundary(trimmed[endName])) endName += 1;
      const name = trimmed.slice(0, endName).toLowerCase();
      if (name === 'br' || name === 'hr') parts.push('\n');
    }
    lastPos = gt + 1;
    pos = gt + 1;
  }
  if (lastPos < s.length) parts.push(s.slice(lastPos));
  return cleanLineSpaces(decodeEntities(parts.join('')));
}

function scanHtmlHeadings(src, maxTags = MAX_TAG_COUNT) {
  const lower = src.toLowerCase();
  const unclosedLevel = [false, false, false, false, false, false, false];
  const matches = [];
  let pos = 0;
  let scanned = 0;
  while (pos < src.length && scanned < maxTags) {
    const idx = lower.indexOf('<h', pos);
    if (idx < 0) break;
    const lvlChar = lower[idx + 2];
    const lvl = lvlChar >= '1' && lvlChar <= '6' ? Number(lvlChar) : 0;
    if (!lvl || !isTagBoundary(lower[idx + 3]) || unclosedLevel[lvl]) {
      pos = idx + 2;
      continue;
    }
    scanned += 1;
    const gt = src.indexOf('>', idx + 3);
    if (gt < 0) break;
    if (src[gt - 1] === '/') {
      pos = gt + 1;
      continue;
    }
    const close = findCloseTag(lower, `h${lvl}`, gt + 1);
    if (!close) {
      unclosedLevel[lvl] = true;
      pos = gt + 1;
      continue;
    }
    matches.push({ index: idx, length: close.end - idx, inner: src.slice(gt + 1, close.start) });
    pos = close.end;
  }
  return matches;
}

function extractHtml(buf) {
  const raw = buf.toString('utf8').replace(/^\uFEFF/, '');
  const sanitized = stripPairedBlocks(
    stripHtmlComments(raw),
    ['script', 'style', 'noscript', 'template'],
    { stripUnclosedToEnd: true },
  );

  const matches = scanHtmlHeadings(sanitized);
  const passages = [];

  if (matches.length === 0) {
    const text = stripHtmlTags(sanitized);
    if (text) passages.push({ location: { section: 1 }, text });
    return { passages, truncated: false };
  }

  const preamble = stripHtmlTags(sanitized.slice(0, matches[0].index));
  if (preamble) passages.push({ location: { section: 1 }, text: preamble });

  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const heading = stripHtmlTags(cur.inner).replace(/\s+/g, ' ').trim();
    const bodyStart = cur.index + cur.length;
    const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : sanitized.length;
    const body = stripHtmlTags(sanitized.slice(bodyStart, bodyEnd));
    const combined = cleanLineSpaces([heading, body].filter(Boolean).join('\n'));
    if (combined) {
      passages.push({
        location: heading ? { heading } : { section: passages.length + 1 },
        text: combined,
      });
    }
  }

  return { passages, truncated: false };
}

function extractMarkdown(buf) {
  const raw = buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const passages = [];
  let inFence = false;
  let fenceChar = '';
  let currentHeading = null;
  let bucket = [];

  const flush = () => {
    const text = cleanLineSpaces(bucket.join('\n'));
    if (text) {
      const location = currentHeading ? { heading: currentHeading } : { section: passages.length + 1 };
      passages.push({ location, text });
    }
    bucket = [];
  };

  for (const line of lines) {
    const fenceM = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceM) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceM[1][0];
      } else if (fenceM[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      bucket.push(line);
      continue;
    }
    if (!inFence) {
      const h = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
      if (h) {
        flush();
        currentHeading = h[1].trim();
        bucket.push(line);
        continue;
      }
    }
    bucket.push(line);
  }
  flush();

  return { passages, truncated: false };
}

function extractPlainText(buf) {
  const text = cleanLineSpaces(buf.toString('utf8').replace(/^\uFEFF/, ''));
  return {
    passages: text ? [{ location: { section: 1 }, text }] : [],
    truncated: false,
  };
}

// ---- Output text length limits ----

function enforceCharBudget(passages, maxExtractedChars, alreadyTruncated) {
  const cap = Math.max(0, Number(maxExtractedChars) || 0);
  const kept = [];
  let used = 0;
  let truncated = Boolean(alreadyTruncated);

  for (const p of passages) {
    const txt = String(p.text ?? '');
    if (!txt) continue;
    const sepLen = kept.length > 0 ? 2 : 0;
    if (used + sepLen >= cap) {
      truncated = true;
      break;
    }
    const avail = cap - used - sepLen;
    if (txt.length <= avail) {
      kept.push({ location: p.location, text: txt });
      used += sepLen + txt.length;
    } else {
      kept.push({ location: p.location, text: txt.slice(0, avail) });
      used += sepLen + avail;
      truncated = true;
      break;
    }
  }

  const text = kept.map((p) => p.text).join('\n\n');
  return { passages: kept, text, charCount: text.length, truncated };
}

function failResult(format, error) {
  return {
    status: 'extract_failed',
    indexStatus: 'extract_failed',
    format,
    text: '',
    passages: [],
    charCount: 0,
    truncated: false,
    needsOcr: false,
    error: String(error || 'Extraction failed'),
  };
}

/**
 * Extract text and location citations (page/slide/sheet/heading) from DOCX, XLSX, PPTX, PDF, HTML, MD, TXT.
 */
export function extractDocument(buffer, opts = {}) {
  const {
    filename = '',
    mimeType = '',
    maxExtractedChars = EXTRACTOR_LIMITS.maxExtractedChars,
    maxRowsPerSheet = EXTRACTOR_LIMITS.maxRowsPerSheet,
    maxPages = EXTRACTOR_LIMITS.maxPages,
    maxSheets = EXTRACTOR_LIMITS.maxSheets,
    maxInputBytes = EXTRACTOR_LIMITS.maxInputBytes,
  } = opts || {};

  const buf = toBuffer(buffer);
  if (!buf) return failResult('unknown', 'Input buffer is required');

  let format = detectFormat(buf, filename, mimeType);
  if (buf.length > maxInputBytes) {
    return failResult(format === 'zip' ? 'unknown' : format, `Input size ${buf.length} exceeds maxInputBytes ${maxInputBytes}`);
  }

  try {
    let rawResult;
    if (format === 'docx' || format === 'xlsx' || format === 'pptx' || format === 'zip') {
      const entries = readZipEntries(buf, { maxInputBytes });
      const entryMap = new Map(entries.map((e) => [e.name.replace(/^\/+/, '').replace(/^(?:\.\/)+/, ''), e.data]));
      if (format === 'zip') {
        const inferred = detectOfficeFormatFromEntries(entryMap);
        if (!inferred) return failResult('unknown', 'Unrecognized ZIP document format');
        format = inferred;
      }
      if (format === 'docx') rawResult = extractDocx(entryMap, { maxPages });
      else if (format === 'xlsx') rawResult = extractXlsx(entryMap, { maxSheets, maxRowsPerSheet });
      else rawResult = extractPptx(entryMap, { maxPages });
    } else if (format === 'pdf') {
      rawResult = extractPdf(buf, { maxPages, maxExtractedChars });
      if (rawResult.passages.length === 0) {
        return {
          status: 'no_text_layer',
          indexStatus: 'no_text_layer',
          format: 'pdf',
          text: '',
          passages: [],
          charCount: 0,
          truncated: false,
          needsOcr: true,
          error: null,
        };
      }
    } else if (format === 'html') {
      rawResult = extractHtml(buf);
    } else if (format === 'md') {
      rawResult = extractMarkdown(buf);
    } else {
      format = 'txt';
      rawResult = extractPlainText(buf);
    }

    const bounded = enforceCharBudget(rawResult.passages, maxExtractedChars, rawResult.truncated);
    return {
      status: 'indexed',
      indexStatus: 'indexed',
      format,
      text: bounded.text,
      passages: bounded.passages,
      charCount: bounded.charCount,
      truncated: bounded.truncated,
      needsOcr: false,
      error: null,
    };
  } catch (err) {
    return failResult(format === 'zip' ? 'unknown' : format, err?.message || 'Document extraction failed');
  }
}
