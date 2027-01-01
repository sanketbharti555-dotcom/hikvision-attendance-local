# Google Sheet → D1 live sync

The dashboard is **automatically synced every hour** from the Google Sheet
`ATTENDANCE_LOGS` tab via a Cloudflare Cron Trigger (`0 * * * *`, UTC).

## How it works (incremental, fast)

1. `scheduled()` in `src/worker/index.js` calls `syncFromSheet(env)` (`src/worker/sync.js`).
2. It reads `MAX(date_time)` from D1, subtracts a 2-day overlap window, and asks Google's
   Visualization API for only rows newer than that cutoff:
   `.../gviz/tq?tqx=out:csv&gid=343087655&tq=SELECT * WHERE C > '<ISO timestamp>'`
   (Google filters server-side — the Worker does not download all 43k rows).
3. Numeric device IDs are mapped via `id_aliases` (`2 → TPC0000AA`, etc.).
4. New rows are inserted with `INSERT OR IGNORE` (unique index on
   `employee_id, date_time, event_type` makes repeated runs idempotent).
5. Only employee-days that gained punches are recomputed in `daily_attendance`, and
   qualifying overtime is auto-drafted in `overtime_requests`.
6. Sync stats are stored in `sync_state` and readable at `GET /api/sync/status`.

## Manual sync

```bash
curl -X POST https://<your-worker>.workers.dev/api/admin/sync \
  -H "x-admin-key: <ADMIN_KEY>"
```

## First-time setup on a new D1 database

```bash
wrangler d1 execute attendance-db --remote --file=scripts/sql/schema.sql
wrangler d1 execute attendance-db --remote --file=scripts/sql/sync_migration.sql
node scripts/import-data.js
wrangler d1 execute attendance-db --remote --file=private/import.sql
```

## Privacy note

The current Google Sheet is readable by anyone with its link (public CSV/gviz endpoint),
which is what makes credential-free server-side sync possible. If you want to restrict
the sheet itself, share it only with a Google service account and move the fetch in
`src/worker/sync.js` to a signed Google API request (the D1 dashboard remains private
either way).
