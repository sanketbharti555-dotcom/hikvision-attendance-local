/**
 * Incremental Google Sheet -> Cloudflare D1 sync.
 *
 * Uses Google Visualization API server-side filtering (tq=SELECT * WHERE C > '<ISO>')
 * so only recent punches are transferred — no 43k-row CSV download every hour.
 * Called by the Worker Cron Trigger and by POST /api/admin/sync.
 */
import { normalizeEmployeeId, toIST } from '../shared/engine.js';
import { recomputeDay } from './day.js';

// SHEET_ID and SHEET_GID (ATTENDANCE_LOGS tab) come from Worker secrets; never hardcode them.

export function parseCsvLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function isoCutoff(maxDateTime, overlapDays = 2) {
  const d = new Date(`${String(maxDateTime).slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - overlapDays);
  return `${d.toISOString().slice(0, 10)}T00:00:00+05:30`;
}

export async function syncFromSheet(env) {
  const SHEET_ID = env.SHEET_ID, SHEET_GID = env.SHEET_GID;
  if (!SHEET_ID || !SHEET_GID) throw new Error('SHEET_ID / SHEET_GID secrets are not set');
  const state = async (key, value) =>
    env.DB.prepare('INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)').bind(key, String(value)).run();

  const last = await env.DB.prepare('SELECT MAX(date_time) AS max FROM raw_punches').first();
  const cutoff = isoCutoff(last?.max || '2026-01-01T00:00:00+05:30');
  const tq = `SELECT * WHERE C > '${cutoff}'`;
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&gid=${SHEET_GID}&tq=${encodeURIComponent(tq)}`;
  const res = await fetch(url, { cf: { cacheTtl: 0 } });
  if (!res.ok) throw new Error(`Sheet fetch failed: HTTP ${res.status}`);
  const csv = await res.text();
  const lines = csv.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { fetched: 0, inserted: 0, daysRecomputed: 0, cutoff };

  const aliasRows = await env.DB.prepare('SELECT raw_id, employee_id FROM id_aliases').all();
  const idMap = Object.fromEntries((aliasRows.results || []).map((r) => [r.raw_id, r.employee_id]));
  const existingRows = await env.DB.prepare('SELECT employee_id, date_time, event_type FROM raw_punches WHERE date_time > ?').bind(cutoff).all();
  const existing = new Set((existingRows.results || []).map((r) => `${r.employee_id}|${r.date_time}|${r.event_type}`));

  const affected = new Map(); // "employeeId|date" -> {employeeId, date}
  const employees = new Map();
  let inserted = 0, fetched = 0;

  // Batch INSERT OR IGNORE (unique index on employee_id, date_time, event_type makes it idempotent)
  const BATCH = 10; // 7 bind vars per row = 70 params, under D1's 100-parameter limit
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    const sql = `INSERT OR IGNORE INTO raw_punches (employee_id, name, date_time, ist_date, event_type, verify_mode, device_name) VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`;
    const binds = batch.flat();
    const result = await env.DB.prepare(sql).bind(...binds).run();
    inserted += result.meta?.changes || 0;
    batch = [];
  };

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length < 6 || !cols[0] || !cols[2]) continue;
    const norm = normalizeEmployeeId(cols[0], idMap);
    const parsed = toIST(cols[2]);
    if (!norm.employeeId || !parsed) continue;
    fetched++;
    const key = `${norm.employeeId}|${cols[2]}|${cols[5] || ''}`;
    if (existing.has(key)) continue;
    existing.add(key);
    employees.set(norm.employeeId, cols[1] || norm.employeeId);
    affected.set(`${norm.employeeId}|${parsed.date}`, { employeeId: norm.employeeId, date: parsed.date });
    batch.push([norm.employeeId, cols[1] || null, cols[2], parsed.date, cols[5] || null, cols[3] || null, cols[4] || null]);
    if (batch.length >= BATCH) await flush();
  }
  await flush();

  for (const [id, name] of employees) {
    await env.DB.prepare(`INSERT OR IGNORE INTO employees (employee_id, name, status, role) VALUES (?, ?, 'active', 'employee')`).bind(id, name).run();
  }
  let daysRecomputed = 0;
  for (const { employeeId, date } of affected.values()) {
    await recomputeDay(env, employeeId, date);
    daysRecomputed++;
  }

  const at = new Date().toISOString();
  await state('last_sync_at', at);
  await state('last_cutoff', cutoff);
  await state('last_fetched', fetched);
  await state('last_inserted', inserted);
  await state('last_days_recomputed', daysRecomputed);
  return { at, cutoff, fetched, inserted, daysRecomputed };
}
