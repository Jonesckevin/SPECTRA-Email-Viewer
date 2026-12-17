# SPECTRA

### **S**uspicious **P**ost & **E**mail **C**apture **T**ool for **R**apid **A**nalysis

A containerized email forensics platform for DFIR analysts. Import email archives, search with full-text queries, run YARA scans, and analyze suspicious indicators // all from a browser.

## Quick Start

```bash
docker compose up -d
```

Open **http://localhost:3000** in your browser.

![Example Image](./example.png)

## Accounts

The same account system is used by every app in the family (Cross-Canvas-Art-Studio,
live-translate, MagnifiJSON, OCR-WebApp, SQL-Navigator, whisper-webapp):

- **On by default** — accounts, self-service registration and one-click guest login all
  work out of the box. The first account registered becomes the administrator.
- **The API is gated** — `REQUIRE_AUTH=true` answers 401 to unauthenticated requests;
  guests satisfy the gate, so a visitor clicks *Continue as guest* and starts working.
  Set `REQUIRE_AUTH=false` for a fully open instance.
- Accounts are stored in `data/auth/users.db` (`USERS_DB`); set a long random
  `SECRET_KEY` so tokens cannot be forged.
- **Passkeys (WebAuthn) are optional** — a signed-in account can add a passkey from the
  account menu and then sign in with Face ID / Touch ID / a security key.
  `REQUIRE_PASSKEY` (2FA) is **off by default**; enable it to refuse password-only
  logins for accounts that have a passkey.

| Variable | Default | Purpose |
|---|---|---|
| `ALLOW_AUTH` | `true` | Master switch for the account system |
| `ALLOW_USER_REGISTRATION` | `true` | Allow self-service account creation |
| `ALLOW_GUEST_LOGIN` | `true` | Allow one-click guest sessions |
| `REQUIRE_AUTH` | `true` | Gate the API behind a token |
| `ALLOW_PASSKEYS` | `true` | Let accounts add WebAuthn passkeys |
| `REQUIRE_PASSKEY` (alias `REQUIRE_2FA`) | `false` | Refuse password-only logins for accounts with a passkey |
| `GUEST_TTL_HOURS` | `24` | Guest session lifetime |
| `SECRET_KEY` | dev value | Signs the auth JWTs — change in production |
| `USERS_DB` | `/app/data/auth/users.db` | Account store location |

## Features

- **Multi-format import**: EML, MSG, MBOX, PST, OST, OLM, EDB
- **Full-text search**: FTS5-powered queries with field filters (`from:`, `to:`, `subject:`, `has:attachment`), boolean operators (`AND`, `OR`, `NOT`), and date ranges
- **Forensic analysis**: 9 heuristic checks on raw headers (spoofing, relay anomalies, forged timestamps, impersonation)
- **YARA scanning**: Write and run YARA rules against email bodies, headers, and attachments with persistent rule storage
- **Statistics dashboard**: Volume over time, top senders/domains, hourly distribution
- **Project/case management**: Isolate cases into separate databases with per-project data
- **Folder watcher**: Drop files into `watch/` for automatic background import
- **Export**: Individual EML download, CSV bulk export, and email-to-image rendering
- **Standalone tools**: Browser-based PST Repair, EML Viewer, and MSG Viewer (no server required)
- **Dark mode**: System-aware with manual toggle

| Service | Stack | Port |
|---------|-------|------|
| Frontend | Vue 3.4, Vite 5, Tailwind CSS, Nginx | 3000 |
| Backend | FastAPI, SQLite FTS5/WAL, Python 3.11 | 8000 |

## Scanner

The forensic scanner runs 9 heuristic checks on raw email headers:

| # | Check | Severity | Detects |
|---|-------|----------|---------|
| 1 | Reply-To ≠ From | HIGH | Phishing redirect |
| 2 | Free provider + org name | HIGH | Impersonation |
| 3 | Long received chain | MEDIUM | Anonymizer relaying |
| 4 | Large hop delay | MEDIUM | Suspicious relay queuing |
| 5 | Negative hop delay | HIGH | Forged Received headers |
| 6 | Suspicious X-Mailer | MEDIUM | Automated sending tools |
| 7 | Missing Message-ID | LOW | Bulk/automated mail |
| 8 | Spam headers present | LOW | Upstream spam flags |
| 9 | Return-Path ≠ From domain | MEDIUM | Envelope spoofing |

> **Note:** All checks require raw headers. Emails from sources that strip raw headers will show "Unknown" risk.
