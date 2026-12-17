'use strict';
/**
 * SPECTRA Preview Pane – file parsers for email forensics formats.
 * Pure Node.js (no vscode import) so this module is unit-testable.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeMimeHeader(value) {
  if (!value) return '';
  // RFC 2047: =?charset?B|Q?...?=
  return String(value).replace(
    /=\?([^*"?]+)\?([BbQq])\?([^?]*)\?=/g,
    (_m, charset, enc, data) => {
      try {
        if (enc.toUpperCase() === 'B') {
          return Buffer.from(data, 'base64').toString('utf8');
        }
        // Q encoding: =XX hex and _ = space
        const bytes = [];
        for (let i = 0; i < data.length; i++) {
          if (data[i] === '=') {
            bytes.push(parseInt(data.substr(i + 1, 2), 16));
            i += 2;
          } else if (data[i] === '_') {
            bytes.push(0x20);
          } else {
            bytes.push(data.charCodeAt(i));
          }
        }
        return Buffer.from(bytes).toString('utf8');
      } catch {
        return data;
      }
    }
  );
}

function decodeBody(buf, charset) {
  if (!buf || !buf.length) return '';
  const cs = (charset || 'utf-8').toLowerCase();
  try {
    // Best-effort: node supports utf-8 family natively; others fall back to latin1.
    if (/^(utf-?8|us-ascii)$/.test(cs)) return buf.toString('utf8');
    if (cs.startsWith('utf-16') || cs.startsWith('utf16')) {
      const le = cs.includes('le') || !cs.includes('be');
      return new TextDecoder(le ? 'utf-16le' : 'utf-16be').decode(buf);
    }
  } catch { /* fall through */ }
  return buf.toString('latin1'); // best effort for legacy charsets
}

function extOf(filePath) {
  return path.extname(filePath).toLowerCase().replace(/^\./, '');
}

// ---------------------------------------------------------------------------
// EML / RFC-822 style parts
// ---------------------------------------------------------------------------

/** Split a raw RFC-822 buffer into headers + body at the first blank line. */
function splitHeadersBody(buf) {
  const sep = buf.indexOf('\r\n\r\n');
  const sep2 = buf.indexOf('\n\n');
  let idx;
  if (sep === -1) idx = sep2 === -1 ? buf.length : sep2;
  else if (sep2 === -1) idx = sep;
  else idx = Math.min(sep, sep2);
  const headerText = buf.slice(0, idx).toString('latin1');
  let bodyBuf = idx >= buf.length ? Buffer.alloc(0) : buf.slice(idx);
  // Strip leading blank lines (header/body separator).
  let b = 0;
  while (b < bodyBuf.length && (bodyBuf[b] === 0x0d || bodyBuf[b] === 0x0a)) b++;
  bodyBuf = bodyBuf.slice(b);
  return { headerText, bodyBuf };
}

/** Unfold RFC-822 header lines (continuation lines start with space/tab). */
function unfoldHeaders(headerText) {
  const lines = headerText.split(/\r?\n/);
  const headers = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && headers.length) {
      headers[headers.length - 1] += ' ' + line.trim();
    } else {
      const i = line.indexOf(':');
      if (i > 0) headers.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
    }
  }
  return headers;
}

/** Build a safe lookup object from header pairs (repeated keys become arrays). */
function headersToObject(pairs) {
  const obj = {};
  for (const [k, v] of pairs) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      if (Array.isArray(obj[k])) obj[k].push(v);
      else obj[k] = [obj[k], v];
    } else {
      obj[k] = v;
    }
  }
  return Object.assign(Object.create(null), obj);
}

/** Parse a raw EML buffer into { headers: {}, subject, from, to, date, html, text }. */
function parseEmlBuffer(buf) {
  const { headerText, bodyBuf } = splitHeadersBody(buf);
  const headers = headersToObject(unfoldHeaders(headerText));

  // If the whole message is multipart, walk parts; otherwise treat as single part.
  const contentType = (headers['content-type'] || 'text/plain').split(';')[0].trim();
  if (/^multipart\//i.test(contentType)) {
    const boundary = extractBoundary(headers['content-type']);
    if (boundary) {
      return parseMimeParts(bodyBuf, boundary, headers);
    }
  }

  const transferEncoding = (headers['content-transfer-encoding'] || '').toLowerCase();
  let body = bodyBuf;
  let decodedFromBase64 = false;
  if (transferEncoding === 'base64') {
    body = Buffer.from(bodyBuf.toString('latin1').replace(/\s+/g, ''), 'base64');
    decodedFromBase64 = true;
  } else if (transferEncoding === 'quoted-printable') body = decodeQuotedPrintable(bodyBuf);

  const charsetMatch = /charset\s*=\s*"?([\w-]+)"?/i.exec(headerText);
  const text = decodeBody(body, charsetMatch && charsetMatch[1]);
  return {
    headers,
    subject: decodeMimeHeader(headers['subject'] || '(no subject)'),
    from: decodeMimeHeader(headers['from'] || ''),
    to: decodeMimeHeader(headers['to'] || ''),
    date: headers['date'] || '',
    html: /^(text\/html|multipart)/i.test(contentType) && looksHtml(text) ? text : null,
    text: /^(text\/plain|)$/i.test(contentType) ? text : (looksHtml(text) ? '' : text),
    decodedFromBase64,
  };
}

function decodeQuotedPrintable(buf) {
  const s = buf.toString('latin1').replace(/=\r?\n/g, '');
  return Buffer.from(s.replace(/=([0-9A-Fa-f]{2})/g, (_m, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  ), 'latin1');
}

function looksHtml(s) {
  return /<\s*(html|body|div|p|br|table)\b/i.test(String(s).slice(0, 2000));
}

/** Walk a MIME tree of parts and pick the best text/html body. */
function parseMimeParts(buf, boundary, parentHeaders) {
  const delim = Buffer.from('\r\n--' + boundary);
  const delimLf = Buffer.from('\n--' + boundary);
  const startDelim = Buffer.from('--' + boundary);

  // Find ALL boundary line-start positions. A boundary delimiter is "--boundary"
  // at the start of a line (preceded by CRLF, LF, or nothing). We collect every
  // such position so we can slice parts between consecutive delimiters, which is
  // robust whether the body starts with the boundary or not.
  const positions = [];
  {
    let p = buf.indexOf(startDelim);
    while (p !== -1) {
      // Ensure this "--boundary" is at a line start: either position 0, or preceded by \n.
      if (p === 0 || buf[p - 1] === 0x0a) positions.push(p);
      p = buf.indexOf(startDelim, p + 1);
    }
  }
  if (!positions.length) return parseEmlBuffer(buf);

  // Collect part buffers between consecutive boundary delimiters.
  const parts = [];
  for (let i = 0; i < positions.length - 1; i++) {
    const delimStart = positions[i];
    const nextDelimStart = positions[i + 1];
    // Skip past the "--boundary" marker and any following CRLF.
    let partStart = delimStart + startDelim.length;
    while (partStart < nextDelimStart && (buf[partStart] === 0x0d || buf[partStart] === 0x0a)) partStart++;
    // End the part just before the CRLF that precedes the next boundary.
    let partEnd = nextDelimStart;
    while (partEnd > partStart && (buf[partEnd - 1] === 0x0d || buf[partEnd - 1] === 0x0a)) partEnd--;
    if (partEnd > partStart) parts.push(buf.slice(partStart, partEnd));
  }

  let bestText = '';
  let bestHtml = null;
  const attachments = [];
  let decodedFromBase64 = false;
  for (const part of parts) {
    if (!part.length) continue;
    const { headerText, bodyBuf } = splitHeadersBody(part);
    const headers = headersToObject(unfoldHeaders(headerText));
    const ctFull = (headers['content-type'] || 'text/plain').trim();
    const ct = ctFull.split(';')[0].trim().toLowerCase();

    // Recurse into nested multipart parts.
    if (/^multipart\//i.test(ct)) {
      const nestedBoundary = extractBoundary(headers['content-type']);
      if (nestedBoundary) {
        const nested = parseMimeParts(bodyBuf, nestedBoundary, parentHeaders);
        if (nested.html && !bestHtml) bestHtml = nested.html;
        if (nested.text && !bestText) bestText = nested.text;
        if (nested.decodedFromBase64) decodedFromBase64 = true;
        if (nested.attachments) attachments.push(...nested.attachments);
        continue;
      }
    }

    if (/^(image|audio|video|application)\//.test(ct)) {
      attachments.push(headers);
      continue;
    }
    let body = bodyBuf;
    const te = (headers['content-transfer-encoding'] || '').toLowerCase();
    if (te === 'base64') {
      body = Buffer.from(bodyBuf.toString('latin1').replace(/\s+/g, ''), 'base64');
      decodedFromBase64 = true;
    } else if (te === 'quoted-printable') body = decodeQuotedPrintable(bodyBuf);
    const charsetMatch = /charset\s*=\s*"?([\w-]+)"?/i.exec(headerText);
    const text = decodeBody(body, charsetMatch && charsetMatch[1]);
    if (/text\/html/.test(ct)) bestHtml = bestHtml || text;
    else if (ct === 'text/plain') bestText = bestText || text;
  }

  return {
    headers: parentHeaders || {},
    subject: decodeMimeHeader((parentHeaders && parentHeaders['subject']) || '(no subject)'),
    from: decodeMimeHeader((parentHeaders && parentHeaders['from']) || ''),
    to: decodeMimeHeader((parentHeaders && parentHeaders['to']) || ''),
    date: (parentHeaders && parentHeaders['date']) || '',
    html: bestHtml,
    text: bestText,
    attachments,
    decodedFromBase64,
  };
}

/** Extract the boundary parameter from a Content-Type header value. */
function extractBoundary(headerValue) {
  if (!headerValue) return null;
  const m = /boundary\s*=\s*"([^"]+)"|boundary\s*=\s*([^\s;]+)/i.exec(headerValue);
  return m ? (m[1] || m[2]) : null;
}

function findBoundary(buf, boundary, from) {
  const d = Buffer.from('\r\n--' + boundary);
  const idx = buf.indexOf(d, from);
  if (idx !== -1) return idx;
  const d2 = Buffer.from('\n--' + boundary);
  return buf.indexOf(d2, from);
}

// ---------------------------------------------------------------------------
// MBOX
// ---------------------------------------------------------------------------

/** Split an mbox file into per-message raw buffers (streaming; safe for huge files). */
function splitMbox(buf, maxMessages) {
  const messages = [];
  let start = -1; // index of "From " line start
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const lineEnd = nl === -1 ? buf.length : nl + 1;
    const isFrom = buf.slice(pos, Math.min(pos + 5, buf.length)).equals(Buffer.from('From '));
    if (isFrom) {
      if (start !== -1) messages.push(buf.slice(start, pos));
      start = pos;
      // No limit – parse all messages.
    }
    pos = lineEnd;
  }
  if (start !== -1) messages.push(buf.slice(start));
  return messages;
}

function parseMbox(filePath, maxMessages) {
  const limit = Infinity; // Parse all messages by default.
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    // Read the file in overlapping chunks so we never hold >2 GiB or the whole
    // file in memory. Each chunk boundary is snapped to a line start.
    const CHUNK = 64 * 1024 * 1024;
    const OVERLAP = 1024 * 1024; // resync window for boundaries spanning chunks
    const messages = [];
    let filePos = 0;
    let carry = Buffer.alloc(0); // bytes from previous chunk not yet attributed
    let carryFileStart = 0;      // file offset where `carry` begins

    while (filePos < size) {
      const len = Math.min(CHUNK, size - filePos);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, filePos);
      filePos += len;

      // Prepend carry (previous tail) unless this is the first chunk.
      let work;
      let workBase; // file offset of work[0]
      if (carry.length && filePos < size + OVERLAP) {
        work = Buffer.concat([carry, buf]);
        workBase = carryFileStart;
        carry = Buffer.alloc(0);
      } else {
        work = buf;
        workBase = filePos - len;
      }

      // Find "From " line starts within this window.
      const starts = [];
      let p = 0;
      while (p < work.length) {
        if (work.slice(p, Math.min(p + 5, work.length)).equals(Buffer.from('From '))) {
          starts.push(p);
          // Skip to next line.
          const nl = work.indexOf(0x0a, p);
          p = nl === -1 ? work.length : nl + 1;
        } else {
          p++;
        }
      }

      if (starts.length) {
        for (let i = 0; i < starts.length; i++) {
          const end = i + 1 < starts.length ? starts[i + 1] : work.length;
          messages.push(work.slice(starts[i], end));
        }
        // Keep the tail of the last message as carry for cross-chunk safety.
        if (filePos < size) {
          const lastStart = starts[starts.length - 1];
          carry = work.slice(Math.max(0, lastStart - OVERLAP));
          carryFileStart = workBase + Math.max(0, lastStart - OVERLAP);
        }
      } else if (filePos < size) {
        // No boundary in this chunk – keep a tail as carry.
        carry = work.slice(Math.max(0, work.length - OVERLAP));
        carryFileStart = workBase + Math.max(0, work.length - OVERLAP);
      }
    }

    if (!messages.length) {
      // Fallback: small file read whole (covers files < chunk with no boundary found above).
      const buf = fs.readFileSync(filePath);
      return splitMbox(buf, Infinity).map((raw) => parseEmlBuffer(raw));
    }
    return messages.map((raw) => parseEmlBuffer(raw));
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// MSG (OLE2 / Compound File Binary) – minimal CFB reader
// ---------------------------------------------------------------------------

const CFB_HEADER_SIZE = 512;

function readCfb(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 512 || buf.slice(0, 8).toString('hex') !== 'd0cf11e0a1b11ae1') {
    throw new Error('Not an OLE2 compound file');
  }
  const sectorSize = 1 << buf.readUInt16LE(30);
  const miniSectorSize = 1 << buf.readUInt16LE(32);
  const numFatSectors = buf.readUInt32LE(44);
  const dirStart = buf.readUInt32LE(48);
  const miniCutoff = buf.readUInt32LE(56);
  const miniFatStart = buf.readUInt32LE(60);
  const difatStart = buf.readUInt32LE(68);
  const numDifat = buf.readUInt32LE(72);

  // Build FAT.
  const fat = [];
  const sectorAt = (sid) => {
    const off = (sid + 1) * sectorSize;
    return buf.slice(off, Math.min(off + sectorSize, buf.length));
  };
  for (let i = 0; i < numFatSectors && i < 100000; i++) {
    const s = sectorAt(i);
    for (let j = 0; j + 4 <= s.length; j += 4) fat.push(s.readUInt32LE(j));
  }
  // DIFAT extension chains.
  let nextDifat = difatStart;
  for (let d = 0; d < numDifat && nextDifat !== 0xFFFFFFFE && nextDifat !== 0xFFFFFFFF; d++) {
    const s = sectorAt(nextDifat);
    for (let j = 0; j + 4 <= sectorSize - 4; j += 4) {
      const sid = s.readUInt32LE(j);
      if (sid < 0xFFFFFFFE) fat.push(s.readUInt32LE(j));
    }
    nextDifat = s.readUInt32LE(sectorSize - 4);
  }

  function chain(startSid, maxSectors) {
    const out = [];
    let sid = startSid;
    while (sid < 0xFFFFFFFA && out.length < (maxSectors || 1e6)) {
      out.push(sid);
      sid = fat[sid] !== undefined ? fat[sid] : 0xFFFFFFFE;
    }
    return Buffer.concat(out.map(sectorAt));
  }

  // Directory stream.
  const dirBuf = chain(dirStart);
  const entries = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    if (!nameLen) continue; // empty entry
    const name = dirBuf.slice(off, off + Math.max(0, nameLen - 2)).toString('utf16le');
    const type = dirBuf[off + 66];
    const start = dirBuf.readUInt32LE(off + 116);
    const size = dirBuf.readUInt32LE(off + 120) >>> 0; // ignore high dword for <4GB files
    entries.push({ name, type, start, size });
  }

  // Mini FAT + mini stream.
  let miniStream = Buffer.alloc(0);
  const rootEntry = entries.find((e) => e.type === 5);
  if (rootEntry && rootEntry.size >= miniCutoff) {
    miniStream = chain(rootEntry.start);
  } else if (rootEntry) {
    // Small root: data lives in regular sectors.
    const s = sectorAt(rootEntry.start);
    miniStream = s.slice(0, rootEntry.size);
  }
  let miniFat = [];
  if (miniFatStart < 0xFFFFFFFA) {
    const mfBuf = chain(miniFatStart);
    for (let j = 0; j + 4 <= mfBuf.length; j += 4) miniFat.push(mfBuf.readUInt32LE(j));
  }

  function readStream(name, typeFilter) {
    const e = entries.find((x) => x.type === (typeFilter || 2) && x.name.toLowerCase() === name.toLowerCase());
    if (!e) return null;
    if (e.size < miniCutoff) {
      // Mini stream chain.
      const chunks = [];
      let sid = e.start;
      while (sid < 0xFFFFFFFA && chunks.length * miniSectorSize < e.size + sectorSize) {
        chunks.push(miniStream.slice(sid * miniSectorSize, (sid + 1) * miniSectorSize));
        sid = miniFat[sid] !== undefined ? miniFat[sid] : 0xFFFFFFFE;
      }
      return Buffer.concat(chunks).slice(0, e.size);
    }
    return chain(e.start).slice(0, e.size);
  }

  return { entries, readStream };
}

/** Parse an Outlook .msg file into a structure similar to parseEmlBuffer. */
function parseMsg(filePath) {
  const cfb = readCfb(filePath);
  const headers = Object.create(null);
  const attachments = [];

  // Named properties live in __properties_version1.0 or substreams of __substg1.0_XXXXXXXX.
  for (const e of cfb.entries) {
    if (!e.name.startsWith('__substg1.0_')) continue;
    const tag = e.name.slice('__substg1.0_'.length).toUpperCase();
    const data = cfb.readStream(e.name, 2);
    if (!data) continue;

    if (tag === '00370102') headers['subject'] = decodeUtf16OrAnsi(data); // PR_SUBJECT? actually 1000 for subject... keep both
    if (/^00?(37|1000)/.test(tag) && tag.endsWith('0102')) headers['subject'] = headers['subject'] || decodeUtf16OrAnsi(data);

    // Sender / recipient streams: __substg1.0_XXXXYY where XX=property, YY type
    if (tag.length >= 8) {
      const prop = tag.slice(0, 4).replace(/^0+/, '') || '0';
      const valType = tag.slice(-4);
      collectAddrBook(headers, attachments, prop, valType, data);
    }
  }

  // Body: prefer HTML (10130102), fall back to plain text (10090102 / 1000001E).
  let html = null;
  let text = '';
  for (const e of cfb.entries) {
    if (!e.name.startsWith('__substg1.0_')) continue;
    const tag = e.name.slice('__substg1.0_'.length).toUpperCase();
    if (tag === '10130102') html = decodeUtf16OrAnsi(cfb.readStream(e.name, 2));
    else if ((tag === '10090102' || tag === '1000001E') && !text) text = decodeUtf16OrAnsi(cfb.readStream(e.name, 2));
    else if (tag.startsWith('100F') || tag.startsWith('1014')) {
      // Attachment blocks: 100F=attach data... handled loosely below.
    }
  }

  return {
    headers,
    subject: headers['subject'] || '(no subject)',
    from: headers['from'] || '',
    to: headers['to'] || '',
    date: headers['date'] || '',
    html,
    text,
    attachments,
  };
}

function decodeUtf16OrAnsi(buf) {
  if (!buf || !buf.length) return '';
  // If even-length and mostly NUL in alternating positions -> UTF-16LE.
  let nulEven = 0;
  const sample = buf.slice(0, Math.min(buf.length, 64));
  for (let i = 1; i < sample.length; i += 2) if (sample[i] === 0) nulEven++;
  if (nulEven > sample.length / 4) return buf.toString('utf16le').replace(/\0/g, '');
  return buf.toString('latin1');
}

// Outlook property IDs we care about for display.
const MSG_PROPS = {
  '3001': 'display-name (sender)', // 0x0C1D? keep simple mapping below
};

function collectAddrBook(headers, attachments, prop, valType, data) {
  const p = parseInt(prop, 16);
  if (p === 0x0c1a || p === 0x0051) headers['from'] = decodeUtf16OrAnsi(data); // SenderEmailAddress / SenderName
  else if (p === 0x0e04 || p === 0x3001) headers['to'] = (headers['to'] ? headers['to'] + ', ' : '') + decodeUtf16OrAnsi(data); // To email / display name
  else if (p === 0x0037) headers['subject'] = decodeUtf16OrAnsi(data);
  else if (p === 0x0039 || p === 0x3002) { /* attachment long filenames – informational */ }
}

// ---------------------------------------------------------------------------
// PST / OST – best-effort structural preview
// ---------------------------------------------------------------------------

/**
 * PST/OST are OLE2 containers with a deep MAPI folder hierarchy. A full
 * parser is out of scope; we provide a structural summary: top-level streams,
 * folder-ish substream names, and counts. This still gives analysts a useful
 * first look without third-party deps.
 */
function parsePstOst(filePath) {
  const cfb = readCfb(filePath);
  const folders = new Map(); // name -> count of child items (rough)
  let itemStreams = 0;
  for (const e of cfb.entries) {
    if (/^__substg1\.0_[0-9A-Fa-f]{8}/.test(e.name)) itemStreams++;
    const m = /^(__nameid|__streams|__substg)/.exec(e.name);
    void m;
  }
  // Substream roots look like "__xxx" or long property names; group by top-level container.
  for (const e of cfb.entries) {
    if (e.type === 1) continue; // storage
    const top = e.name.split('__')[0] || '(root)';
    folders.set(top, (folders.get(top) || 0) + 1);
  }
  return {
    kind: path.extname(filePath).slice(1).toUpperCase(),
    entryCount: cfb.entries.length,
    itemStreams,
    topLevelGroups: [...folders.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50),
  };
}

// ---------------------------------------------------------------------------
// OLM – best-effort: modern Outlook for Mac uses a SQLite-backed store or
// a directory bundle. Detect and report.
// ---------------------------------------------------------------------------

function parseOlm(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.slice(0, 16).toString('latin1').startsWith('SQLite format 3')) {
    return { kind: 'OLM', note: 'SQLite database – open with SQL-Navigator for full inspection.' };
  }
  try {
    const cfb = readCfb(filePath);
    return parsePstOst.call(null, filePath) && { kind: 'OLM (OLE2)', entryCount: cfb.entries.length };
  } catch {
    return { kind: 'OLM', note: 'Unrecognized container format.' };
  }
}

// ---------------------------------------------------------------------------
// Dispatch + HTML rendering
// ---------------------------------------------------------------------------

function parseFile(filePath) {
  const ext = extOf(filePath);
  switch (ext) {
    case 'eml': return { type: 'email', data: parseEmlBuffer(fs.readFileSync(filePath)) };
    case 'msg': return { type: 'email', data: parseMsg(filePath) };
    case 'mbox': return { type: 'mbox', data: parseMbox(filePath) };
    case 'pst':
    case 'ost': return { type: 'store', data: parsePstOst(filePath) };
    case 'olm': return { type: 'store', data: parseOlm(filePath) };
    default: throw new Error(`Unsupported file type: ${ext}`);
  }
}

function renderEmailHtml(msg, title) {
  const body = msg.html
    ? `<iframe sandbox="" srcdoc="${escapeHtml(msg.html)}" style="width:100%;height:60vh;border:0;background:#fff"></iframe>`
    : `<pre class="text-body">${escapeHtml(msg.text || '(no body)')}</pre>`;
  const atts = (msg.attachments || [])
    .map((h) => `<li><code>${escapeHtml(h['content-disposition'] || h['content-type'] || 'attachment')}</code></li>`)
    .join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  body{font-family:var(--vscode-font-family,system-ui);color:var(--vscode-foreground,#ccc);background:var(--vscode-editor-background,#1e1e1e);margin:0;padding:12px}
  table.meta td{padding:2px 8px;vertical-align:top}
  table.meta td.k{opacity:.7;white-space:nowrap}
  .att{border-top:1px solid var(--vscode-panel-border,#444);margin-top:12px;padding-top:8px}
  pre.text-body{white-space:pre-wrap;word-break:break-word;background:var(--vscode-textBlockQuote-background,rgba(127,127,127,.1));padding:8px;border-radius:4px}
  .badge{display:inline-block;margin-left:6px;padding:1px 6px;font-size:.75em;border-radius:8px;background:var(--vscode-badge-background,#4d4d4d);color:var(--vscode-badge-foreground,#fff);vertical-align:middle}
</style></head><body>
<h2>${escapeHtml(msg.subject)}${msg.decodedFromBase64 ? ' <span class="badge" title="Body was base64-encoded and has been decoded">base64 ✓</span>' : ''}</h2>
<table class="meta">
  <tr><td class="k">From</td><td>${escapeHtml(msg.from)}</td></tr>
  <tr><td class="k">To</td><td>${escapeHtml(msg.to)}</td></tr>
  <tr><td class="k">Date</td><td>${escapeHtml(msg.date)}</td></tr>
</table>
${atts ? `<div class="att"><strong>Attachments (${(msg.attachments || []).length}):</strong></div><ul>${atts}</ul>` : ''}
<div class="body">${body}</div>
</body></html>`;
}

function renderMboxHtml(messages, title) {
  const items = messages.map((m, i) => `
    <details ${i === 0 ? 'open' : ''}>
      <summary><strong>${escapeHtml(m.subject)}</strong> – ${escapeHtml(m.from)} (${escapeHtml(m.date)})</summary>
      ${m.html
        ? `<iframe sandbox="" srcdoc="${escapeHtml(m.html)}" style="width:100%;height:50vh;border:0;background:#fff"></iframe>`
        : `<pre class="text-body">${escapeHtml((m.text || '(no body)').slice(0, 20000))}</pre>`}
    </details>
    <hr>`).join('\n');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  body{font-family:var(--vscode-font-family,system-ui);color:var(--vscode-foreground,#ccc);background:var(--vscode-editor-background,#1e1e1e);margin:0;padding:12px}
  details{margin:8px 0} summary{cursor:pointer}
  pre.text-body{white-space:pre-wrap;word-break:break-word;background:var(--vscode-textBlockQuote-background,rgba(127,127,127,.1));padding:8px;border-radius:4px}
</style></head><body>
<h2>${escapeHtml(title)} <small>(${messages.length} messages)</small></h2>
${items || '<p>(no messages found)</p>'}
</body></html>`;
}

/** Page-oriented mbox preview: only the requested page of messages is rendered. */
function renderMboxPageHtml(messages, title, info) {
  const { page, pageSize, total, query } = info;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const first = total ? page * pageSize + 1 : 0;
  const last = Math.min(total, (page + 1) * pageSize);
  const items = messages.map((m, i) => `
    <details ${i === 0 ? 'open' : ''}>
      <summary><strong>${escapeHtml(m.subject)}</strong> – ${escapeHtml(m.from)} (${escapeHtml(m.date)})</summary>
      ${m.html
        ? `<iframe sandbox="" srcdoc="${escapeHtml(m.html)}" style="width:100%;height:50vh;border:0;background:#fff"></iframe>`
        : `<pre class="text-body">${escapeHtml((m.text || '(no body)').slice(0, 20000))}</pre>`}
    </details>
    <hr>`).join('\n');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  body{font-family:var(--vscode-font-family,system-ui);color:var(--vscode-foreground,#ccc);background:var(--vscode-editor-background,#1e1e1e);margin:0;padding:12px}
  details{margin:8px 0} summary{cursor:pointer}
  pre.text-body{white-space:pre-wrap;word-break:break-word;background:var(--vscode-textBlockQuote-background,rgba(127,127,127,.1));padding:8px;border-radius:4px}
  .toolbar{position:sticky;top:0;z-index:5;display:flex;gap:6px;align-items:center;padding:8px;margin:-12px -12px 12px;background:var(--vscode-editor-background,#1e1e1e);border-bottom:1px solid var(--vscode-panel-border,#444)}
  .toolbar input{flex:1;padding:6px 8px;background:var(--vscode-input-background,#3c3c3c);color:inherit;border:1px solid var(--vscode-input-border,#555);border-radius:4px;font-family:inherit}
  .toolbar button{padding:6px 10px;cursor:pointer}
  .stats{opacity:.75;white-space:nowrap;font-size:.9em}
</style></head><body>
<div class="toolbar">
  <input id="q" type="text" placeholder="Search all messages (subject / from / to / body), Enter to run…" value="${escapeHtml(query || '')}">
  <button onclick="send({cmd:'search',q:document.getElementById('q').value})">Search</button>
  <button onclick="send({cmd:'clear'})" title="Clear filter">✕</button>
  <span class="stats">${total ? `${first.toLocaleString()}–${last.toLocaleString()} of ${total.toLocaleString()}` : '0 messages'}</span>
  <button onclick="send({cmd:'page',dir:-1})" ${page === 0 ? 'disabled' : ''}>◀</button>
  <button onclick="send({cmd:'page',dir:1})" ${page >= pages - 1 ? 'disabled' : ''}>▶</button>
</div>
${items || '<p>(no messages found)</p>'}
<script>
  const api = acquireVsCodeApi();
  function send(m) { api.postMessage(m); }
  document.getElementById('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') send({ cmd: 'search', q: e.target.value }); });
</script>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Lazy MBOX indexing – keeps multi-GB boxes viable
// ---------------------------------------------------------------------------

const FROM_LINE = Buffer.from('From ');

/**
 * Stream-scan an open mbox file for the byte offset of every "From " separator.
 * Only offsets (numbers) are kept in memory, so even very large files stay
 * viable. Chunks overlap by 4 bytes so separators spanning a chunk edge are
 * still found exactly once.
 */
function scanMboxOffsetsFd(fd) {
  const size = fs.fstatSync(fd).size;
  const CHUNK = 64 * 1024 * 1024;
  const offsets = [];
  let filePos = 0;      // absolute file position of the next read
  let carryBuf = Buffer.alloc(0); // last up-to-4 bytes of the previous chunk

  while (filePos < size) {
    const len = Math.min(CHUNK, size - filePos);
    const buf = Buffer.allocUnsafe(len + carryBuf.length);
    if (carryBuf.length) buf.set(carryBuf, 0);
    fs.readSync(fd, buf, carryBuf.length, len, filePos);
    const chunkStart = filePos; // absolute offset of buf[carryBuf.length]
    filePos += len;

    let idx = buf.indexOf(FROM_LINE);
    while (idx !== -1) {
      offsets.push(chunkStart - carryBuf.length + idx);
      idx = buf.indexOf(FROM_LINE, idx + 1);
    }
    carryBuf = buf.slice(Math.max(0, len - 4)); // keep last up-to-4 bytes for edge-spanning matches
  }
  return offsets;
}

/** Read and parse a single mbox message given its byte range [start, end). */
function readMboxRange(fd, start, end) {
  const len = Math.max(0, end - start);
  if (!len) return null;
  const buf = Buffer.allocUnsafe(len);
  fs.readSync(fd, buf, 0, len, start);
  return parseEmlBuffer(buf);
}

/** Case-insensitive substring test across the searchable fields of a message. */
function messageMatches(msg, qLower) {
  if (!msg) return false;
  const hay = [msg.subject, msg.from, msg.to, msg.text, msg.html]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  return hay.includes(qLower);
}

/**
 * Streaming search over every message in an mbox. Reads one message at a time
 * from the file (never holds more than a page in memory), yields to the event
 * loop periodically so the UI stays responsive, and reports progress.
 */
async function searchMboxAsync(fd, offsets, query, onProgress) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const size = fs.fstatSync(fd).size;
  const matches = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : size;
    let msg = null;
    try { msg = readMboxRange(fd, start, end); } catch { /* skip unreadable message */ }
    if (messageMatches(msg, q)) matches.push(i);
    if ((i & 0xff) === 0) {
      if (onProgress) onProgress(i + 1, offsets.length);
      await new Promise((r) => setImmediate(r));
    }
  }
  return matches;
}

function renderStoreHtml(info, title) {
  const rows = (info.topLevelGroups || [])
    .map(([name, count]) => `<tr><td><code>${escapeHtml(name)}</code></td><td>${count}</td></tr>`)
    .join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  body{font-family:var(--vscode-font-family,system-ui);color:var(--vscode-foreground,#ccc);background:var(--vscode-editor-background,#1e1e1e);margin:0;padding:12px}
  table td{padding:2px 8px}
</style></head><body>
<h2>${escapeHtml(title)}</h2>
<p>Type: <strong>${escapeHtml(info.kind || 'store')}</strong> – ${info.entryCount} OLE2 entries, ~${info.itemStreams} property streams.</p>
${info.note ? `<p><em>${escapeHtml(info.note)}</em></p>` : ''}
${rows ? `<table>${rows}</table>` : ''}
</body></html>`;
}

function renderPreview(filePath) {
  const name = path.basename(filePath);
  const parsed = parseFile(filePath);
  if (parsed.type === 'email') return renderEmailHtml(parsed.data, name);
  if (parsed.type === 'mbox') return renderMboxSearchable(parsed.data, name);
  return renderStoreHtml(parsed.data, name);
}

module.exports = {
  escapeHtml,
  decodeMimeHeader,
  parseEmlBuffer,
  splitHeadersBody,
  extractBoundary,
  splitMbox,
  parseFile,
  renderPreview,
  scanMboxOffsetsFd,
  readMboxRange,
  searchMboxAsync,
  messageMatches,
};