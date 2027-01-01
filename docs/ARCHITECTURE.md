# Architecture & Data Flow — Employee Attendance App

This repo is the **employee-facing** dashboard. It is one Cloudflare Worker that serves the UI and a JSON API, reads a Google Sheet (punch logs) into a Cloudflare D1 database on a schedule, and computes attendance with a pure, shared rules engine. The companion **admin app** (separate repo) reads the same D1 database and manages rules, holidays, reviews and Sheet write-back.

> GitHub renders the Mermaid diagrams below. No real data, IDs or secrets are stored in this repo (see `docs/PRIVACY.md`).

---

## 1. Components

```mermaid
flowchart LR
  subgraph Google["Google (external)"]
    SHEET[("ATTENDANCE_LOGS tab<br/>raw device punches")]
    ROSTER[("Departments spreadsheet<br/>Employees tab (Status)")]
  end

  subgraph CF["Cloudflare"]
    CRON{{"Cron trigger<br/>daily 00:00 UTC"}}
    subgraph W["Employee Worker (this repo)"]
      API["HTTP API<br/>/api/login, /api/dashboard,<br/>/api/day, /api/corrections,<br/>/api/review-request, /api/overtime"]
      SYNC["sync.js<br/>incremental Sheet → D1"]
      ROST["roster.js<br/>active-status check (cached)"]
      LIVE["live.js<br/>read-time recalculation"]
      ENGINE["shared/engine.js<br/>punch pairing, late/early, status<br/>(pure JS, no I/O)"]
      RULES["shared/rules.js<br/>effective rule, holidays, specials"]
      UI["Static UI (src/ui)<br/>dashboard, review modal, theme"]
    end
    D1[("D1 database<br/>raw_punches, daily_attendance,<br/>employees, punch_corrections,<br/>overtime_requests, attendance_rules,<br/>special_timings, holidays, leave_days,<br/>correction_requests, sheet_write_queue")]
  end

  Employee(["Employee browser"])
  Admin(["Admin app (separate repo,<br/>same D1)"])

  CRON --> SYNC
  SHEET -- "gviz CSV (read)" --> SYNC
  SYNC -- "INSERT OR IGNORE<br/>+ recompute day" --> D1
  ROSTER -- "gviz CSV (cached 10 min)" --> ROST
  Employee --> UI
  UI --> API
  API --> ROST
  API --> LIVE
  LIVE --> RULES
  LIVE --> ENGINE
  LIVE -- "SELECT only" --> D1
  API -- "writes: corrections,<br/>review requests, OT" --> D1
  Admin -. "rules, holidays, leave,<br/>approvals (same D1)" .-> D1
```

**Why this split**
- The **engine is pure** (no network, no D1), so the same code runs in the Worker, in Node tests and in the admin app. Both apps always agree.
- **Dashboard numbers are computed at read time** from raw punches + the admin's rules, holidays, special timings and leave. Changing a rule in the admin app changes employee numbers immediately, with no re-sync.
- **Writes are kept small.** The free D1 tier has a daily row-write limit, so only the sync and explicit user actions write.

---

## 2. Data flow: Sheet → D1 (scheduled sync)

```mermaid
sequenceDiagram
  autonumber
  participant Cron as Cron (00:00 UTC)
  participant Sync as sync.js
  participant Sheet as Google Sheet (ATTENDANCE_LOGS)
  participant D1 as D1 database

  Cron->>Sync: scheduled(event)
  Sync->>D1: read latest synced time (MAX date_time in raw_punches)
  Sync->>Sheet: gviz CSV query for rows after that time
  Sheet-->>Sync: new punch rows (6 columns)
  Sync->>Sync: normalise IDs (id_aliases), parse date-time (IST)
  Sync->>D1: INSERT OR IGNORE raw_punches (idempotent)
  Sync->>D1: recompute affected employee-days → daily_attendance
  Sync->>D1: record sync_state (progress)
  Note over Sync,D1: Re-running the same window changes nothing (idempotent).
```

**Idempotency:** `raw_punches` has a unique index on (employee, date_time, event_type), and `INSERT OR IGNORE` skips duplicates. Re-running a sync is safe. The sync window starts from the newest punch already stored.

---

## 3. Data flow: a dashboard request

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant W as Worker /api/dashboard
  participant R as roster.js
  participant D as D1
  participant L as live.js + engine

  B->>W: GET /api/dashboard?month=YYYY-MM (cookie hv_session)
  W->>W: verify JWT, load employee, status = active
  W->>R: is employee Active in master roster? (cached)
  R-->>W: yes / no (resigned → 401)
  W->>D: attendance_rules, special_timings, holidays,<br/>leave_days, raw_punches, punch_corrections (range)
  D-->>W: rows (read only)
  W->>L: for every date in range (capped at today IST)
  L->>L: effectiveRule → tolerance, shift window, weekly off, specials
  L->>L: resolveDay(punches, correction) → pairs, late, early, flags
  L->>L: status: PRESENT / LATE / EARLY / REVIEW / HOLIDAY / WEEKLY_OFF / LEAVE
  L-->>W: days[] + summary
  W-->>B: JSON (summary cards, report, review list)
```

**Status rules (same in both apps)**
- Holiday with no punch → `HOLIDAY`. Holiday with punches → worked, flagged `WORKED_ON_HOLIDAY`.
- Weekly off with no punch → `WEEKLY_OFF`.
- Working day with no punch → `LEAVE` (approved leave, or "not punched").
- Needs confirmation → `REVIEW`.

---

## 4. Punch logic (the engine)

```mermaid
flowchart TD
  A["Raw punches for one IST day<br/>(event_type is NOT trusted)"] --> B["Dedupe identical punches within 5 s"]
  B --> C{"Next punch is within 2 min<br/>of the open IN?"}
  C -- yes --> D["Discard accidental double punch"]
  C -- no --> E{"State = IN ?"}
  E -- "yes, and within 10 min after<br/>a closed pair" --> F["Discard accidental double punch-out"]
  E -- "yes" --> G["Open IN, state = OUT"]
  E -- "no (state OUT)" --> H["Close pair IN → OUT, state = IN"]
  G --> C
  H --> C
  F --> C
  C -- "end of day" --> I{"Open IN left?"}
  I -- "no" --> J["Pairs complete"]
  I -- "yes, near shift end" --> K["Missing punch-in suggestion<br/>(one-time Clear / Confirm)"]
  I -- "otherwise" --> L["REVIEW"]
  J --> M["Late = first IN − shift start − grace<br/>Early = shift end − last OUT − grace<br/>(exact seconds, floored to minutes)"]
```

Constants live in `src/shared/engine.js` (`DEFAULT_POLICY`): shift 10:00–19:00, grace 15 (overridden per employee by the rule), 2-min double-punch window, 10-min double-OUT window.

---

## 5. Review and correction flow

```mermaid
sequenceDiagram
  autonumber
  participant E as Employee
  participant W as Employee Worker
  participant D as D1
  participant A as Admin app
  participant H as Head/Admin

  E->>W: Clear/Confirm punches for a day
  W->>D: INSERT punch_corrections (one per day, latest wins)
  Note over W,D: Applied at read time; no Sheet write
  E->>W: Request Admin Review (type, punch times, note)
  W->>D: INSERT correction_requests (status = pending)
  H->>A: Review Queue → approve / reject
  A->>D: UPDATE request, recompute day (rules-aware)
  A->>D: INSERT sheet_write_queue (optional write-back)
  Note over A,D: Sheet write-back is gated (see admin repo docs/WRITE_BACK.md)
```

---

## 6. Authentication and access

```mermaid
flowchart LR
  L["Login: employee ID (+ optional password)"] --> C{"Employee row exists<br/>and status = active?"}
  C -- no --> X["401 / 403"]
  C -- yes --> R{"Master roster says Active?"}
  R -- no --> X
  R -- yes --> T["Sign JWT → HttpOnly cookie hv_session"]
  T --> P["Every API call re-checks active + roster"]
```

- A resigned employee is blocked even if their D1 row still says active, because the master roster is checked on every request.
- Admin uses a separate cookie (`hv_admin`) and only accepts Head/Admin accounts.

---

## 7. Deployment

```mermaid
flowchart LR
  G["GitHub repo (public code)"] -->|"git push"| DEV["Local / CI"]
  DEV -->|"wrangler deploy"| CF["Cloudflare Worker<br/>+ static assets (src/ui)"]
  DEV -->|"wrangler d1 execute"| D1[("D1 schema + data")]
  CF --> D1
  CRON["cron: 0 0 * * * (UTC)"] --> CF
```

**Config that is not in git:** Worker secrets (`JWT_SECRET`, `SHEET_ID`, `SHEET_GID`, `ROSTER_SHEET_ID`), the account-specific D1 database ID in `wrangler.toml`, and all private CSV or SQL data (kept in a gitignored `private/` folder).

---

## 8. Folder map

| Path | Purpose |
|---|---|
| `src/worker/index.js` | Router: all `/api/*` routes, auth checks, dashboard and day endpoints |
| `src/worker/sync.js` | Scheduled Sheet → D1 sync (incremental, idempotent) |
| `src/worker/day.js` | Stored-row helpers and `recomputeDay` (used after sync and corrections) |
| `src/worker/live.js` | Read-time recalculation with rules, holidays, specials and leave |
| `src/worker/roster.js` | Master roster status check (cached) |
| `src/shared/engine.js` | Punch pairing, late/early, statuses (pure) |
| `src/shared/rules.js` | Effective rule resolution, working-day calendar, performance scoring (pure) |
| `src/ui/` | `index.html`, `app.js`, `styles.css`: dashboard, review modal, light/dark theme |
| `scripts/sql/` | D1 schema (`schema.sql`, `sync_migration.sql`) |
| `tests/` | Engine and rule tests (`node --test tests/`) |
| `docs/SYNC.md` | Sync details |
| `docs/PRIVACY.md`, `docs/TOKEN_SAFETY.md` | Privacy and secret-handling rules |

---

## 9. Setup in short

0. Copy `.env.example` to `.env` (gitignored), fill in the values, then run `scripts/push-secrets.sh` to push the secrets to Cloudflare.
1. Create a D1 database and apply `scripts/sql/schema.sql` (then `sync_migration.sql`).
2. Set Worker secrets (`JWT_SECRET`) with `wrangler secret put`.
3. Set the Sheet IDs as Worker secrets (never in git): `SHEET_ID` (punch-log spreadsheet), `SHEET_GID` (ATTENDANCE_LOGS tab id), `ROSTER_SHEET_ID` (master roster spreadsheet). Example: `printf '%s' "$VALUE" | wrangler secret put SHEET_ID`.
4. `wrangler deploy`. The cron then syncs the Sheet daily.
5. Run tests with `node --test tests/`.
