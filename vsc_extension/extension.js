'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { renderPreview, scanMboxOffsetsFd, readMboxRange, searchMboxAsync } = require('./src/parse');

const SUPPORTED = ['.eml', '.msg', '.mbox', '.pst', '.ost', '.olm'];
/** Panels opened per window, keyed by file path (so re-opening focuses existing). */
const openPanels = new Map(); // workspaceFolder -> Map<path, WebviewPanel>

function isSupported(p) {
  return SUPPORTED.includes(path.extname(p).toLowerCase());
}

// ---------------------------------------------------------------------------
// Lazy MBOX state: byte offsets only; message bodies are read on demand.
// ---------------------------------------------------------------------------

const mboxState = new Map(); // filePath -> { fd, offsets, page, query, matches }

function getMboxState(filePath) {
  let st = mboxState.get(filePath);
  if (!st) {
    const fd = fs.openSync(filePath, 'r');
    st = { fd, offsets: null, page: 0, query: '', matches: null };
    mboxState.set(filePath, st);
  }
  return st;
}

function closeMboxState(filePath) {
  const st = mboxState.get(filePath);
  if (st && st.fd !== undefined) {
    try { fs.closeSync(st.fd); } catch { /* already closed */ }
  }
  mboxState.delete(filePath);
}

/** Render one page of an mbox preview from the lazy state. */
function renderMboxPage(state, title) {
  const pageSize = vscode.workspace.getConfiguration('spectraPreview').get('mboxPageSize', 200);
  const total = state.matches ? state.matches.length : state.offsets.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (state.page >= pages) state.page = pages - 1;

  let msgs = [];
  if (total > 0) {
    const size = fs.fstatSync(state.fd).size;
    for (let i = state.page * pageSize; i < Math.min(total, (state.page + 1) * pageSize); i++) {
      const idx = state.matches ? state.matches[i] : i;
      const start = state.offsets[idx];
      const end = idx + 1 < state.offsets.length ? state.offsets[idx + 1] : size;
      try { msgs.push(readMboxRange(state.fd, start, end)); } catch { /* skip */ }
    }
  }

  const info = { page: state.page, pageSize, total, query: state.query };
  return renderMboxPageHtml(msgs, title, info);
}

function renderMboxPageHtml(messages, title, info) {
  // Reuse the parser's page renderer via a tiny shim to avoid duplicating markup.
  const { escapeHtml } = require('./src/parse');
  const items = messages.map((m) => `
    <details>
      <summary><strong>${escapeHtml(m.subject)}</strong> – ${escapeHtml(m.from)} (${escapeHtml(m.date)})${m.decodedFromBase64 ? ' <span class="badge" title="Body was base64-encoded and has been decoded">base64 ✓</span>' : ''}</summary>
      ${m.html
        ? `<iframe sandbox="" srcdoc="${escapeHtml(m.html)}" style="width:100%;height:50vh;border:0;background:#fff"></iframe>`
        : `<pre class="text-body">${escapeHtml((m.text || '(no body)').slice(0, 20000))}</pre>`}
    </details>
    <hr>`).join('\n');
  const { page, pageSize, total, query } = info;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const first = total ? page * pageSize + 1 : 0;
  const last = Math.min(total, (page + 1) * pageSize);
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
  .badge{display:inline-block;margin-left:6px;padding:1px 6px;font-size:.75em;border-radius:8px;background:var(--vscode-badge-background,#4d4d4d);color:var(--vscode-badge-foreground,#fff);vertical-align:middle}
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

function activate(context) {
  const opener = vscode.commands.registerCommand('spectraPreview.openFile', async (uri) => {
    const target = uri instanceof vscode.Uri ? uri : activeEditorUri();
    if (!target) {
      vscode.window.showWarningMessage('SPECTRA: no file selected.');
      return;
    }
    const filePath = target.fsPath;
    if (!isSupported(filePath)) {
      vscode.window.showErrorMessage(`SPECTRA: unsupported type ${path.extname(filePath) || '(none)'}. Supported: ${SUPPORTED.join(', ')}`);
      return;
    }

    await openPreview(context, filePath);
  });

  const closeAll = vscode.commands.registerCommand('spectraPreview.closeAll', () => {
    for (const map of openPanels.values()) {
      for (const panel of map.values()) panel.dispose();
    }
    openPanels.clear();
  });

  context.subscriptions.push(opener, closeAll);
}

async function openPreview(context, filePath) {
  const key = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))?.uri.toString() || filePath;
  if (!openPanels.has(key)) openPanels.set(key, new Map());
  const map = openPanels.get(key);

  const ext = path.extname(filePath).toLowerCase();
  const isMbox = ext === '.mbox';

  // For mbox: lazy-open the file and scan offsets in the background.
  if (isMbox) {
    try { getMboxState(filePath); } catch (err) {
      vscode.window.showErrorMessage(`SPECTRA: cannot open ${path.basename(filePath)} – ${err.message}`);
      return;
    }
  }

  let html;
  try {
    if (isMbox) {
      const st = mboxState.get(filePath);
      // Kick off the offset scan asynchronously; show a placeholder first.
      html = renderMboxPageHtml([], path.basename(filePath), { page: 0, pageSize: 200, total: 0, query: '' });
      setTimeout(async () => {
        try {
          st.offsets = scanMboxOffsetsFd(st.fd);
          panel.webview.html = renderMboxPage(st, path.basename(filePath));
        } catch (err) {
          vscode.window.showErrorMessage(`SPECTRA: mbox scan failed – ${err.message}`);
        }
      }, 0);
    } else {
      html = renderPreview(filePath);
    }
  } catch (err) {
    vscode.window.showErrorMessage(`SPECTRA: failed to parse ${path.basename(filePath)} – ${err.message}`);
    return;
  }

  const existing = map.get(filePath);
  if (existing) {
    existing.reveal(vscode.ViewColumn.Beside, true);
    existing.webview.html = html;
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'spectraPreview',
    `SPECTRA: ${path.basename(filePath)}`,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
    { enableScripts: true, retainContextWhenHidden: true }
  );
  panel.webview.html = html;
  map.set(filePath, panel);

  // Handle messages from the webview (search / paging).
  panel.webview.onDidReceiveMessage(async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const st = mboxState.get(filePath);
    if (!st) return;
    try {
      if (msg.cmd === 'search') {
        st.query = String(msg.q || '').trim();
        panel.webview.html = renderMboxPageHtml([], path.basename(filePath), { page: 0, pageSize: 200, total: 0, query: st.query });
        // Run the search in the background; update when done.
        setTimeout(async () => {
          try {
            if (!st.offsets) st.offsets = scanMboxOffsetsFd(st.fd);
            const matches = await searchMboxAsync(st.fd, st.offsets, st.query, (done, total) => {
              // Progress could be shown via a status bar; keep it simple for now.
            });
            st.matches = matches;
            st.page = 0;
            panel.webview.html = renderMboxPage(st, path.basename(filePath));
          } catch (err) {
            vscode.window.showErrorMessage(`SPECTRA: search failed – ${err.message}`);
          }
        }, 0);
      } else if (msg.cmd === 'clear') {
        st.query = '';
        st.matches = null;
        st.page = 0;
        panel.webview.html = renderMboxPage(st, path.basename(filePath));
      } else if (msg.cmd === 'page') {
        const pageSize = vscode.workspace.getConfiguration('spectraPreview').get('mboxPageSize', 200);
        const total = st.matches ? st.matches.length : (st.offsets ? st.offsets.length : 0);
        const pages = Math.max(1, Math.ceil(total / pageSize));
        st.page = Math.max(0, Math.min(pages - 1, st.page + msg.dir));
        panel.webview.html = renderMboxPage(st, path.basename(filePath));
      }
    } catch (err) {
      vscode.window.showErrorMessage(`SPECTRA: message handler error – ${err.message}`);
    }
  });

  panel.onDidDispose(() => {
    map.delete(filePath);
    closeMboxState(filePath);
  });

  // Watch the file and live-refresh the preview (mbox only; others are small).
  if (!isMbox) {
    try {
      const watcher = fs.watch(filePath, { persistent: false }, () => {
        setTimeout(() => {
          try { panel.webview.html = renderPreview(filePath); } catch { /* file may be mid-write */ }
        }, 250);
      });
      context.subscriptions.push({ dispose: () => watcher.close() });
    } catch { /* watching is best-effort */ }
  }
}

function activeEditorUri() {
  const ed = vscode.window.activeTextEditor;
  return ed ? ed.document.uri : undefined;
}

function deactivate() {}

module.exports = { activate, deactivate };