/**
 * Cloudflare Worker — API for Hidden Vision Attendance.
 * Serves the static UI from src/ui (via [assets]) and JSON APIs under /api/*.
 * All data lives in D1 (private). Nothing here is public except the code itself.
 */
import { summarizeDays, presentDaysOf, applyHalfDayQuota, DEFAULT_POLICY } from '../shared/engine.js';
import { signToken, verifyToken, verifyPassword, getCookie, sessionCookie, clearCookie, json } from './auth.js';
import { rowToDay, recomputeDay } from './day.js';
import { liveContext, liveDay, windowDates, todayIst } from './live.js';
import { computePerformance, workingDayCount, rankingFormula } from '../shared/rules.js';
import { syncFromSheet } from './sync.js';
import { isRosterActive } from './roster.js';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type, x-admin-key' };

async function authUser(request, env) {
  const token = getCookie(request, 'hv_session');
  const payload = await verifyToken(token, env.JWT_SECRET || 'dev-secret-change-me');
  if (!payload) return null;
  const emp = await env.DB.prepare('SELECT employee_id, name, department_id, status, role FROM employees WHERE employee_id = ?').bind(payload.sub).first();
  if (!emp || emp.status !== 'active') return null;
  if (!(await isRosterActive(env, emp.employee_id))) return null; // master sheet says resigned/unknown
  return emp;
}

async function isAdmin(request, env) {
  const key = request.headers.get('x-admin-key');
  if (key && env.ADMIN_KEY && key === env.ADMIN_KEY) return true;
  const user = await authUser(request, env);
  return user && (user.role === 'admin' || user.role === 'head');
}

export default {
  async scheduled(controller, env) {
    try {
      await syncFromSheet(env);
    } catch (err) {
      console.error('Scheduled sheet sync failed:', err);
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

    try {
      // ---- Health ----
      if (path === '/api/health') return json({ ok: true, policy: DEFAULT_POLICY }, 200, CORS);

      // ---- Login ----
      if (path === '/api/login' && request.method === 'POST') {
        const { employeeId, password } = await request.json();
        const id = String(employeeId || '').trim().toUpperCase();
        const emp = await env.DB.prepare('SELECT * FROM employees WHERE employee_id = ?').bind(id).first();
        if (!emp) return json({ error: 'Employee not found' }, 401, CORS);
        if (emp.status !== 'active') return json({ error: 'Account is not active. Contact admin.' }, 403, CORS);
        if (!(await isRosterActive(env, emp.employee_id))) return json({ error: 'Account is not active. Contact admin.' }, 403, CORS);
        if (emp.password_hash && password && !(await verifyPassword(password, emp.password_hash))) {
          return json({ error: 'Invalid password' }, 401, CORS);
        }
        if (emp.password_hash && !password) return json({ error: 'Password required' }, 401, CORS);
        const token = await signToken({ sub: emp.employee_id, role: emp.role }, env.JWT_SECRET || 'dev-secret-change-me');
        return json({ ok: true, user: { employeeId: emp.employee_id, name: emp.name, role: emp.role } }, 200, { ...CORS, 'set-cookie': sessionCookie(token) });
      }

      if (path === '/api/logout' && request.method === 'POST') {
        return json({ ok: true }, 200, { ...CORS, 'set-cookie': clearCookie() });
      }

      // ---- Admin: trigger a Sheet -> D1 sync ----
      if (path === '/api/admin/sync' && request.method === 'POST') {
        if (!(await isAdmin(request, env))) return json({ error: 'Forbidden' }, 403, CORS);
        const stats = await syncFromSheet(env);
        return json({ ok: true, ...stats }, 200, CORS);
      }

      if (path === '/api/sync/status') {
        const rows = await env.DB.prepare('SELECT key, value FROM sync_state').all();
        return json({ state: Object.fromEntries((rows.results || []).map((r) => [r.key, r.value])) }, 200, CORS);
      }

      const user = await authUser(request, env);
      if (!user) return json({ error: 'Unauthorized' }, 401, CORS);

      if (path === '/api/me') {
        const dept = user.department_id
          ? await env.DB.prepare('SELECT DepartmentID, DepartmentName FROM departments WHERE DepartmentID = ?').bind(user.department_id).first()
          : null;
        return json({ user, department: dept }, 200, CORS);
      }

      // ---- Dashboard (week / month / year) ----
      if (path === '/api/dashboard') {
        const month = url.searchParams.get('month'); // YYYY-MM
        const year = url.searchParams.get('year');   // YYYY
        const from = url.searchParams.get('from');   // YYYY-MM-DD (weekly)
        const to = url.searchParams.get('to');       // YYYY-MM-DD (weekly)
        let f, t;
        if (from && to) { f = from; t = to; }
        else if (month) { const [y, m] = month.split('-').map(Number); f = `${month}-01`; t = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; }
        else if (year) { f = `${year}-01-01`; t = `${year}-12-31`; }
        else { t = todayIst(); const d = new Date(`${t}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 89); f = d.toISOString().slice(0, 10); }
        const dates = windowDates(f, t);
        const ctx = await liveContext(env, user.employee_id, f, t);
        const resolved = applyHalfDayQuota(dates.map((d) => liveDay(ctx, d)));
        const summary = summarizeDays(resolved);
        // Calendar-aware counts: only days with punches are "present"; leave/holiday/weekly-off are not absences
        summary.presentDays = presentDaysOf(resolved);
        summary.halfDays = resolved.filter((d) => d.status === 'HALF_DAY').length;
        summary.leaveDays = resolved.filter((d) => d.status === 'LEAVE').length;
        summary.holidayDays = resolved.filter((d) => d.status === 'HOLIDAY').length;
        summary.weeklyOffDays = resolved.filter((d) => d.status === 'WEEKLY_OFF').length;
        summary.absentDays = 0;
        const approved = await env.DB.prepare(`SELECT COALESCE(SUM(ot_minutes),0) AS mins FROM overtime_requests WHERE employee_id = ? AND status = 'approved'`)
          .bind(user.employee_id).first();
        summary.approvedOtHours = Math.round(((approved?.mins || 0) / 60) * 10) / 10;
        const avail = await env.DB.prepare('SELECT MIN(work_date) AS minDate, MAX(work_date) AS maxDate FROM daily_attendance WHERE employee_id = ?')
          .bind(user.employee_id).first();
        // Same ranking formula as the admin app (shared/rules.js). Rank needs all employees, so only the score is shown here.
        const workingDays = workingDayCount({ from: f, to: t, rule: ctx.rule, holidays: ctx.holidays });
        const leaveDays = resolved.filter((d) => d.status === 'LEAVE').length;
        const excusedDays = resolved.filter((d) => d.status === 'LEAVE' && ctx.leave[d.date]).length;
        const performance = computePerformance(resolved, { workingDays, leaveDays, excusedDays });
        return json({ summary, performance, formula: rankingFormula(), days: resolved, available: avail, rule: ctx.rule ? { punchIn: ctx.rule.punch_in, punchOut: ctx.rule.punch_out, toleranceMinutes: ctx.rule.tolerance_minutes, weeklyOff: ctx.rule.weekly_off_json } : null, range: { from: f, to: t } }, 200, CORS);
      }

      // ---- Day detail ----
      if (path === '/api/day') {
        const date = url.searchParams.get('date');
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date required' }, 400, CORS);
        const ctx = await liveContext(env, user.employee_id, date, date);
        const punches = await env.DB.prepare('SELECT date_time, event_type, verify_mode, device_name FROM raw_punches WHERE employee_id = ? AND ist_date = ? ORDER BY date_time')
          .bind(user.employee_id, date).all();
        return json({ day: liveDay(ctx, date), punches: punches.results || [] }, 200, CORS);
      }

      // ---- Punch correction (one-time Clear/Confirm) ----
      if (path === '/api/corrections' && request.method === 'POST') {
        const { date, action, pairs, reason } = await request.json();
        if (!date || !Array.isArray(pairs) || !pairs.length) return json({ error: 'date and pairs are required' }, 400, CORS);
        await env.DB.prepare('INSERT INTO punch_corrections (employee_id, work_date, action, resolved_pairs_json, reason, resolved_by) VALUES (?, ?, ?, ?, ?, ?)')
          .bind(user.employee_id, date, action || 'CONFIRMED', JSON.stringify(pairs), reason || null, user.employee_id).run();
        await env.DB.prepare('INSERT INTO audit_logs (actor, action, target, details_json) VALUES (?, ?, ?, ?)')
          .bind(user.employee_id, 'PUNCH_CORRECTION', `${user.employee_id}/${date}`, JSON.stringify({ action, pairs })).run();
        const day = await recomputeDay(env, user.employee_id, date);
        return json({ ok: true, day }, 200, CORS);
      }

      // ---- Employee -> Admin review request ----
      if (path === '/api/review-request' && request.method === 'POST') {
        const { date, pairs, reason, type, note } = await request.json();
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Array.isArray(pairs) || !pairs.length) return json({ error: 'date and pairs required' }, 400, CORS);
        const clean = pairs.map((p) => ({ in: p.in || null, out: p.out || null })).filter((p) => p.in || p.out);
        if (!clean.length) return json({ error: 'Add at least one IN or OUT time' }, 400, CORS);
        const exists = await env.DB.prepare("SELECT id FROM correction_requests WHERE employee_id = ? AND work_date = ? AND status = 'pending'").bind(user.employee_id, date).first();
        if (exists) return json({ ok: true, alreadyPending: true, id: exists.id }, 200, CORS);
        const label = String(type || 'Punch correction').slice(0, 40);
        const text = String(note || reason || '').slice(0, 500);
        const r = await env.DB.prepare("INSERT INTO correction_requests (employee_id, work_date, requested_pairs_json, reason, status) VALUES (?, ?, ?, ?, 'pending')")
          .bind(user.employee_id, date, JSON.stringify(clean), text ? `${label}: ${text}` : label).run();
        return json({ ok: true, id: r.meta?.last_row_id }, 200, CORS);
      }

      // ---- Overtime ----
      if (path === '/api/overtime') {
        const rows = await env.DB.prepare('SELECT * FROM overtime_requests WHERE employee_id = ? ORDER BY work_date DESC')
          .bind(user.employee_id).all();
        return json({ requests: rows.results || [] }, 200, CORS);
      }
      if (path === '/api/overtime/request' && request.method === 'POST') {
        const { date } = await request.json();
        const row = await env.DB.prepare('SELECT * FROM overtime_requests WHERE employee_id = ? AND work_date = ?')
          .bind(user.employee_id, date).first();
        if (!row) return json({ error: 'No OT draft for this date' }, 404, CORS);
        await env.DB.prepare(`UPDATE overtime_requests SET status = 'pending', requested_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(row.id).run();
        return json({ ok: true }, 200, CORS);
      }
      if (path === '/api/overtime/approve' && request.method === 'POST') {
        if (!(await isAdmin(request, env))) return json({ error: 'Forbidden' }, 403, CORS);
        const { id, decision, remark } = await request.json();
        const status = decision === 'approved' ? 'approved' : 'rejected';
        await env.DB.prepare(`UPDATE overtime_requests SET status = ?, approved_by = ?, approved_at = CURRENT_TIMESTAMP, remark = ? WHERE id = ?`)
          .bind(status, user.employee_id, remark || null, id).run();
        return json({ ok: true }, 200, CORS);
      }

      // ---- Admin: employee list + status ----
      if (path === '/api/admin/employees') {
        if (!(await isAdmin(request, env))) return json({ error: 'Forbidden' }, 403, CORS);
        const rows = await env.DB.prepare('SELECT employee_id, name, department_id, status, role, resignation_date FROM employees ORDER BY name').all();
        return json({ employees: rows.results || [] }, 200, CORS);
      }
      if (path === '/api/admin/employees/status' && request.method === 'POST') {
        if (!(await isAdmin(request, env))) return json({ error: 'Forbidden' }, 403, CORS);
        const { employeeId, status, resignationDate } = await request.json();
        if (!['active', 'resigned'].includes(status)) return json({ error: 'Invalid status' }, 400, CORS);
        await env.DB.prepare('UPDATE employees SET status = ?, resignation_date = ? WHERE employee_id = ?')
          .bind(status, resignationDate || null, employeeId).run();
        await env.DB.prepare('INSERT INTO audit_logs (actor, action, target, details_json) VALUES (?, ?, ?, ?)')
          .bind(user.employee_id, 'EMPLOYEE_STATUS', employeeId, JSON.stringify({ status })).run();
        return json({ ok: true }, 200, CORS);
      }

      return json({ error: 'Not found' }, 404, CORS);
    } catch (err) {
      return json({ error: 'Internal error', detail: String(err?.message || err) }, 500, CORS);
    }
  },
};
