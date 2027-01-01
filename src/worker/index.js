/**
 * Cloudflare Worker — API for Hidden Vision Attendance.
 * Serves the static UI from src/ui (via [assets]) and JSON APIs under /api/*.
 * All data lives in D1 (private). Nothing here is public except the code itself.
 */
import { resolveDay, summarizeDays, DEFAULT_POLICY } from '../shared/engine.js';
import { signToken, verifyToken, verifyPassword, getCookie, sessionCookie, clearCookie, json } from './auth.js';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type, x-admin-key' };

async function authUser(request, env) {
  const token = getCookie(request, 'hv_session');
  const payload = await verifyToken(token, env.JWT_SECRET || 'dev-secret-change-me');
  if (!payload) return null;
  const emp = await env.DB.prepare('SELECT employee_id, name, department_id, status, role FROM employees WHERE employee_id = ?').bind(payload.sub).first();
  if (!emp || emp.status !== 'active') return null;
  return emp;
}

async function isAdmin(request, env) {
  const key = request.headers.get('x-admin-key');
  if (key && env.ADMIN_KEY && key === env.ADMIN_KEY) return true;
  const user = await authUser(request, env);
  return user && (user.role === 'admin' || user.role === 'head');
}

async function rowToDay(row) {
  return {
    date: row.work_date, status: row.status, firstIn: row.first_in, lastOut: row.last_out,
    workedMinutes: row.worked_minutes, breakMinutes: row.break_minutes,
    lateByMinutes: row.late_by_minutes, lateMinutes: row.late_minutes, earlyMinutes: row.early_minutes,
    otMinutes: row.ot_minutes, otEligible: !!row.ot_eligible,
    flags: JSON.parse(row.flags_json || '[]'), confidence: row.confidence,
    needsReview: !!row.needs_review, isConfirmed: !!row.is_confirmed,
    pairs: JSON.parse(row.pairs_json || '[]'),
    suggestion: row.suggestion_json ? JSON.parse(row.suggestion_json) : null,
    rawPunchCount: row.raw_punch_count,
  };
}

async function recomputeDay(env, employeeId, workDate) {
  const punches = await env.DB.prepare('SELECT date_time, event_type FROM raw_punches WHERE employee_id = ? AND ist_date = ? ORDER BY date_time')
    .bind(employeeId, workDate).all();
  const correctionRow = await env.DB.prepare('SELECT action, resolved_pairs_json FROM punch_corrections WHERE employee_id = ? AND work_date = ? ORDER BY id DESC LIMIT 1')
    .bind(employeeId, workDate).first();
  const correction = correctionRow
    ? { action: correctionRow.action, pairs: JSON.parse(correctionRow.resolved_pairs_json) }
    : null;
  const day = resolveDay({ date: workDate, punches: punches.results || [], correction });
  await env.DB.prepare(`INSERT INTO daily_attendance
    (employee_id, work_date, first_in, last_out, worked_minutes, break_minutes, status, late_by_minutes, late_minutes, early_minutes, ot_minutes, ot_eligible, flags_json, confidence, needs_review, is_confirmed, pairs_json, suggestion_json, raw_punch_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(employee_id, work_date) DO UPDATE SET
      first_in=excluded.first_in, last_out=excluded.last_out, worked_minutes=excluded.worked_minutes,
      break_minutes=excluded.break_minutes, status=excluded.status, late_by_minutes=excluded.late_by_minutes,
      late_minutes=excluded.late_minutes, early_minutes=excluded.early_minutes, ot_minutes=excluded.ot_minutes,
      ot_eligible=excluded.ot_eligible, flags_json=excluded.flags_json, confidence=excluded.confidence,
      needs_review=excluded.needs_review, is_confirmed=excluded.is_confirmed, pairs_json=excluded.pairs_json,
      suggestion_json=excluded.suggestion_json, raw_punch_count=excluded.raw_punch_count`)
    .bind(employeeId, workDate, day.firstIn, day.lastOut, day.workedMinutes, day.breakMinutes, day.status,
      day.lateByMinutes, day.lateMinutes, day.earlyMinutes, day.otMinutes, day.otEligible ? 1 : 0,
      JSON.stringify(day.flags), day.confidence, day.needsReview ? 1 : 0, correction ? 1 : 0,
      JSON.stringify(day.pairs), day.suggestion ? JSON.stringify(day.suggestion) : null, day.rawPunchCount)
    .run();
  // Auto-draft OT when eligible
  if (day.otEligible && day.otMinutes > 0) {
    await env.DB.prepare(`INSERT OR IGNORE INTO overtime_requests (employee_id, work_date, ot_minutes, status) VALUES (?, ?, ?, 'draft')`)
      .bind(employeeId, workDate, day.otMinutes).run();
  }
  return day;
}

export default {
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
        let rows;
        if (from && to) {
          rows = await env.DB.prepare('SELECT * FROM daily_attendance WHERE employee_id = ? AND work_date >= ? AND work_date <= ? ORDER BY work_date')
            .bind(user.employee_id, from, to).all();
        } else if (month) {
          rows = await env.DB.prepare('SELECT * FROM daily_attendance WHERE employee_id = ? AND substr(work_date,1,7) = ? ORDER BY work_date')
            .bind(user.employee_id, month).all();
        } else if (year) {
          rows = await env.DB.prepare('SELECT * FROM daily_attendance WHERE employee_id = ? AND substr(work_date,1,4) = ? ORDER BY work_date')
            .bind(user.employee_id, year).all();
        } else {
          rows = await env.DB.prepare('SELECT * FROM daily_attendance WHERE employee_id = ? ORDER BY work_date DESC LIMIT 90')
            .bind(user.employee_id).all();
        }
        const resolved = [];
        for (const r of rows.results || []) resolved.push(await rowToDay(r));
        const summary = summarizeDays(resolved);
        const approved = await env.DB.prepare(`SELECT COALESCE(SUM(ot_minutes),0) AS mins FROM overtime_requests WHERE employee_id = ? AND status = 'approved'`)
          .bind(user.employee_id).first();
        summary.approvedOtHours = Math.round(((approved?.mins || 0) / 60) * 10) / 10;
        const avail = await env.DB.prepare('SELECT MIN(work_date) AS minDate, MAX(work_date) AS maxDate FROM daily_attendance WHERE employee_id = ?')
          .bind(user.employee_id).first();
        return json({ summary, days: resolved, available: avail }, 200, CORS);
      }

      // ---- Day detail ----
      if (path === '/api/day') {
        const date = url.searchParams.get('date');
        const row = await env.DB.prepare('SELECT * FROM daily_attendance WHERE employee_id = ? AND work_date = ?')
          .bind(user.employee_id, date).first();
        if (!row) return json({ error: 'No record for this date' }, 404, CORS);
        const punches = await env.DB.prepare('SELECT date_time, event_type, verify_mode, device_name FROM raw_punches WHERE employee_id = ? AND ist_date = ? ORDER BY date_time')
          .bind(user.employee_id, date).all();
        return json({ day: await rowToDay(row), punches: punches.results || [] }, 200, CORS);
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
