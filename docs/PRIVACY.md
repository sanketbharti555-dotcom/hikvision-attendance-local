# Privacy boundary

| Public (this repo) | Private (never committed) |
|---|---|
| `src/` code, `scripts/`, `tests/`, `docs/` | `private/*.csv`, `private/import.sql`, `private/id_map.json` |
| Synthetic demo data (`DEMO001`) | Real employee names, IDs, punches, departments |
| Schema (`scripts/sql/schema.sql`) | `.dev.vars`, `JWT_SECRET`, `ADMIN_KEY`, GitHub tokens |

Rules:
1. `.gitignore` blocks `private/`, `*.csv`, `*.xlsx`, `*.db`, `.env*`, `.dev.vars*`.
2. Run a secret scan before every push (e.g. `gitleaks detect`).
3. Real data lives only in Cloudflare D1 (private) — reachable solely through the
   authenticated Worker API. There is no public URL for the database.
4. The demo server (`scripts/local-server.js`) uses synthetic data only.
