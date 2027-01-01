import { resolveDay } from '../shared/engine.js';
import { effectiveRule } from '../shared/rules.js';

/** Policy (shift, tolerance, lunch) for one employee-day: special timing > employee rule > default. */
export async function policyFor(env, employeeId, date) {
  const rule = await env.DB.prepare('SELECT * FROM attendance_rules WHERE employee_id = ?').bind(employeeId).first();
  const sp = await env.DB.prepare('SELECT * FROM special_timings WHERE employee_id = ?').bind(employeeId).all();
  return effectiveRule({
    rule: rule ? { ...rule, weekly_off_json: rule.weekly_off_json || '[0]' } : undefined,
    specials: sp.results || [], date, holidays: new Set(),
  }).policy;
}

export async function rowToDay(row) {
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

/** Recompute one employee-day from raw_punches (+ any confirmed correction) and update daily_attendance + OT draft. */
export async function recomputeDay(env, employeeId, workDate) {
  const punches = await env.DB.prepare('SELECT date_time, event_type FROM raw_punches WHERE employee_id = ? AND ist_date = ? ORDER BY date_time')
    .bind(employeeId, workDate).all();
  const correctionRow = await env.DB.prepare('SELECT action, resolved_pairs_json FROM punch_corrections WHERE employee_id = ? AND work_date = ? ORDER BY id DESC LIMIT 1')
    .bind(employeeId, workDate).first();
  const correction = correctionRow
    ? { action: correctionRow.action, pairs: JSON.parse(correctionRow.resolved_pairs_json) }
    : null;
  const policy = await policyFor(env, employeeId, workDate);
  const day = resolveDay({ date: workDate, punches: punches.results || [], policy, correction });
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
  if (day.otEligible && day.otMinutes > 0) {
    await env.DB.prepare(`INSERT OR IGNORE INTO overtime_requests (employee_id, work_date, ot_minutes, status) VALUES (?, ?, ?, 'draft')`)
      .bind(employeeId, workDate, day.otMinutes).run();
  }
  return day;
}
