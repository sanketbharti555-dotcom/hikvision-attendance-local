# Hikvision — Attendance (Private by Design)

A fast, private attendance system where **the code is public but the data is not**.

- **GitHub (public):** this repo — UI, punch-resolution engine, schema, docs, synthetic demo data.
- **Cloudflare (private):** Pages (static UI) + Worker (API) + D1 (SQLite) hold all real attendance data.
  D1/R2 are never public; only the authenticated Worker can read them.
- **No Render / no cold starts:** the UI is static on Cloudflare's edge; day-level results are
  pre-computed at import time, so a month view reads ~30 rows instead of thousands of punches.

## Features

- Employee-ID login; **resigned employees are blocked** (`employees.status = 'active'` required).
- Monthly & yearly dashboard: present / late / early / overtime days, late % and early % charts,
  approved OT hours, average worked hours.
- Punch timeline per day + **one-time Clear/Confirm** for ambiguous days.
- Overtime workflow: auto-drafted from punches → employee requests → Head/Admin approves →
  only **approved** OT counts in reports.
- Admin endpoints to mark employees active/resigned (audit-logged).
- **Hourly live sync** from the Google Sheet to D1 via a Cloudflare Cron Trigger;
  incremental server-side query, idempotent inserts, only changed days recomputed
  (see `docs/SYNC.md`).

## Punch logic (the interesting part)

Device `EVENT_TYPE` codes (38/75/104/76) are **not** trusted as IN/OUT — real logs contain
different codes at the same second for the same person. Direction is inferred from
chronological order + shift window (`10:00–19:00`, 15 min grace):

| Situation | Handling |
|---|---|
| `10:00 IN, 10:01 OUT, 19:00 OUT` | ≤2 min OUT = accidental double punch → discarded, day = `10:00–19:00` |
| `10:00 IN, 13:00 OUT, 19:00 punch` | `MISSING_PUNCH_IN` flag, low confidence, excluded from OT until confirmed |
| Numeric IDs (`2.0`, `47.0`) | mapped to canonical IDs via `private/id_map.json` (admin-owned) |

See `src/shared/engine.js` (pure, dependency-free, fully tested in `tests/`).

## Run the demo (no account needed)

```bash
npm test          # 9 engine tests
npm run preview   # http://localhost:8787 — login with DEMO001
```

## Deploy to Cloudflare

```bash
npm i -g wrangler
wrangler login
wrangler d1 create attendance-db          # paste the id into wrangler.toml
wrangler d1 execute attendance-db --file=scripts/sql/schema.sql
node scripts/import-data.js               # reads private/*.csv → private/import.sql
wrangler d1 execute attendance-db --file=private/import.sql
wrangler secret put JWT_SECRET
wrangler secret put ADMIN_KEY
wrangler deploy
```

`private/` (real CSVs, generated SQL, ID maps) is **gitignored** — see `docs/PRIVACY.md`.
Never commit tokens or `.dev.vars` — see `docs/TOKEN_SAFETY.md`.

---
## Complete 3-Part Hikvision Attendance Architecture

This repository is part of a 3-repository, zero-cost end-to-end attendance platform built by **Sanket Bharti**:

1. **Stage 1 — Hardware-to-Cloud Bridge:** [hikvision-cloud-attendance-bridge](https://github.com/sanketbharti555-dotcom/hikvision-cloud-attendance-bridge) — Node.js HTTPS push bridge connecting Hikvision biometric hardware to Google Sheets (`ATTENDANCE_LOGS`) with no local PC or port forwarding.
2. **Stage 2 — Employee Attendance Portal:** [hikvision-attendance-local](https://github.com/sanketbharti555-dotcom/hikvision-attendance-local) — Private-by-design Cloudflare Pages + Workers + D1 employee dashboard with hourly Google Sheets Cron sync.
3. **Stage 3 — Admin Management & 2-Way Sync App:** [hikvision-attendance-admin](https://github.com/sanketbharti555-dotcom/hikvision-attendance-admin) — Cloudflare Workers + D1 admin portal for per-employee rules, holidays, performance rankings, and two-way correction write-back to Google Sheets.

**Portfolio:** [sanketbharti555-dotcom.github.io](https://sanketbharti555-dotcom.github.io/)
