# SPECTRA Email Viewer (VS Code extension)

A VS Code sub-project of SPECTRA that opens each email-forensics file type in a
**Preview Pane window** — a webview panel rendered beside the editor, themed to
your current VS Code color theme.

Supported types: **EML, MSG, MBOX, PST, OST, OLM**

| Type | What you see |
|------|--------------|
| `.eml` | Subject / From / To / Date header table + rendered HTML body (sandboxed iframe) or plain text; attachment list for multipart messages |
| `.msg` | Same layout — parsed with a built-in minimal OLE2/CFB reader (no third-party deps), including UTF-16 property streams and HTML body |
| `.mbox` | **Lazy architecture**: only byte offsets are scanned in memory; messages are read on demand. Search box at top filters all messages (subject/from/to/body) with pagination (200 per page by default, configurable via `spectraPreview.mboxPageSize`) |
| `.pst` / `.ost` | Structural summary: OLE2 entry count, property-stream count, top-level container groups (full MAPI folder parsing is out of scope) |
| `.olm` | Container detection (SQLite-backed store vs. other) with guidance |

<p align="center">
  <img src="https://raw.githubusercontent.com/Jonesckevin/SPECTRA-Email-Viewer/main/vsc_extension/media/example0.png" alt="SPECTRA preview pane example" width="49%">
  <img src="https://raw.githubusercontent.com/Jonesckevin/SPECTRA-Email-Viewer/main/vsc_extension/media/example1.png" alt="SPECTRA preview pane example" width="49%">
</p>

## How it works

- `src/parse.js` — pure Node.js parsers (no `vscode` import), unit-tested:
  - RFC-822 header unfolding, RFC-2047 encoded-word decoding, quoted-printable / base64 bodies, MIME multipart walking
  - mbox splitting on `From ` separator lines
  - minimal Compound File Binary (OLE2) reader for `.msg`
- `extension.js` — VS Code glue: context-menu command opens a webview panel
  beside the editor; file watcher live-refreshes the preview.

## Commands

- **SPECTRA: Open in Preview Pane Window** — right-click any supported file in
  the Explorer, or use the editor title context menu.
- **SPECTRA: Close All Preview Windows**

## Develop & test

```bash
npm install
npm test          # parser unit tests (zero dependencies)
npm run bundle    # esbuild -> out/extension.js
npm run package   # produce a .vsix with @vscode/vsce
```

To try it: press `F5` in this folder ("Run Extension" launch), or install the
`.vsix` produced by `npm run package` via *Extensions → Install from VSIX*.

Or use the helper script (builds the VSIX and optionally installs it):

```powershell
.\build.ps1            # tests + bundle + package VSIX
.\build.ps1 -Install   # same, then install into local VS Code
```

## Notes / limitations

- **Mbox performance**: The lazy architecture keeps multi-GB boxes viable — only byte offsets are held in memory, and message bodies are read on demand from the file descriptor. Search runs as a streaming pass in the extension host (not the webview), yielding to the event loop periodically so the UI stays responsive.
- PST/OST full message-level parsing would require a MAPI property parser; the current view is structural. Point analysts at the parent SPECTRA backend for deep PST import (it already supports PST/OST/OLM server-side).
- Legacy charsets other than UTF-8/UTF-16 fall back to latin1 best-effort.