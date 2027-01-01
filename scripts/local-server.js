/**
 * Zero-dependency local preview server.
 * Serves src/ui + a demo API (synthetic data, no real attendance).
 * Run: npm run preview  →  http://localhost:8787
 * This is ONLY for UI testing. Production uses the Cloudflare Worker + D1.
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDay, summarizeDays } from '../src/shared/engine.js';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const uiDir = join(root, 'src', 'ui');
const PORT = process.env.PORT || 8787;

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

// ---------- Synthetic demo data (deterministic, no real employees) ----------
const EMPLOYEES = [
  { employee_id: 'DEMO001', name: 'Demo Employee One', department: 'IT', role: 'employee' },
  { employee_id: 'DEMO002', name: 'Demo Employee Two', department: 'HR', role: 'head' },
];
const DATES = [];
for (let d = 1; d <= 28; d++) DATES.push(`2026-01-${String(d).padStart(2, '0')}`);
const PATTERNS = [
  ['10:00:00', '19:00:00'],                                   // clean
  ['10:00:00', '10:01:00', '19:00:00'],                       // accidental double OUT
  ['10:00:00', '13:00:00', '19:00:00'],                       // missed punch-in
  ['10:45:00', '19:00:00'],                                   // late
  ['09:50:00', '18:00:00'],                                   // early
  ['09:55:00', '20:30:00'],                                   // overtime
  ['09:55:00', '13:00:00', '14:00:00', '19:00:00'],           // lunch break
];
const store = new Map(); // employeeId -> Map(date -> {punches, correction})
for (const emp of EMPLOYEES) {
  const m = new Map();
  DATES.forEach((date, i) => {
    const times = PATTERNS[i % PATTERNS.length];
    m.set(date, { punches: times.map((t) => ({ date_time: `${date}T${t}+05:30`, event_type: '38.0' })), correction: null });
  });
  store.set(emp.employee_id, m);
}
let currentUser = EMPLOYEES[0];

function resolveAll(empId) {
  const m = store.get(empId);
  return [...m.keys()].sort().map((date) => {
    const e = m.get(date);
    return resolveDay({ date, punches: e.punches, correction: e.correction });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
  };
  const body = async () => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  };

  try {
    if (url.pathname === '/api/health') return send(200, { ok: true, demo: true });
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const { employeeId } = await body();
      const emp = EMPLOYEES.find((e) => e.employee_id === String(employeeId).toUpperCase()) || EMPLOYEES[0];
      currentUser = emp;
      return send(200, { ok: true, user: { employeeId: emp.employee_id, name: emp.name, role: emp.role } });
    }
    if (url.pathname === '/api/logout') return send(200, { ok: true });
    if (url.pathname === '/api/me') {
      return send(200, { user: { employee_id: currentUser.employee_id, name: currentUser.name, department_id: null, status: 'active', role: currentUser.role }, department: { DepartmentID: 'DEMO', DepartmentName: currentUser.department } });
    }
    if (url.pathname === '/api/dashboard') {
      const month = url.searchParams.get('month');
      const year = url.searchParams.get('year');
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      let days = resolveAll(currentUser.employee_id);
      if (from && to) days = days.filter((d) => d.date >= from && d.date <= to);
      else if (month) days = days.filter((d) => d.date.startsWith(month));
      else if (year) days = days.filter((d) => d.date.startsWith(year));
      const summary = summarizeDays(days);
      summary.approvedOtHours = Math.round(days.filter((d) => d.otEligible).reduce((s, d) => s + d.otMinutes, 0) / 60 * 10) / 10;
      return send(200, { summary, days, available: { minDate: DATES[0], maxDate: DATES[DATES.length - 1] } });
    }
    if (url.pathname === '/api/day') {
      const date = url.searchParams.get('date');
      const entry = store.get(currentUser.employee_id).get(date);
      if (!entry) return send(404, { error: 'No record' });
      return send(200, { day: resolveDay({ date, punches: entry.punches, correction: entry.correction }), punches: entry.punches });
    }
    if (url.pathname === '/api/corrections' && req.method === 'POST') {
      const { date, action, pairs } = await body();
      const entry = store.get(currentUser.employee_id).get(date);
      if (!entry) return send(404, { error: 'No record' });
      entry.correction = { action, pairs };
      return send(200, { ok: true, day: resolveDay({ date, punches: entry.punches, correction: entry.correction }) });
    }
    if (url.pathname === '/api/overtime') return send(200, { requests: [] });
    if (url.pathname === '/api/overtime/request') return send(200, { ok: true });

    // Static UI
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const data = await readFile(join(uiDir, file));
    return send(200, data, MIME[extname(file)] || 'application/octet-stream');
  } catch (err) {
    if (err.code === 'ENOENT') return send(404, 'Not found', 'text/plain');
    return send(500, { error: String(err?.message || err) });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`Demo preview: http://localhost:${PORT} (login with DEMO001)`));
