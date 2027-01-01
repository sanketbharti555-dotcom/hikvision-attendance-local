// Live, read-only recalculation of employee days using the admin-managed calendar:
// per-employee Attendance Rules, Special Timing, Holiday Calendar and Leave Days.
// Nothing is written to D1 here (keeps the daily row-write budget safe).
import { resolveDay } from '../shared/engine.js';
import { effectiveRule, datesBetween } from '../shared/rules.js';

export const todayIst = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

export async function liveContext(env, employeeId, from, to) {
  const [rule, specials, hol, leaves, punches, corr] = await Promise.all([
    env.DB.prepare('SELECT * FROM attendance_rules WHERE employee_id = ?').bind(employeeId).first(),
    env.DB.prepare('SELECT * FROM special_timings WHERE employee_id = ?').bind(employeeId).all(),
    env.DB.prepare('SELECT date, name FROM holidays WHERE date >= ? AND date <= ?').bind(from, to).all(),
    env.DB.prepare("SELECT work_date, leave_type FROM leave_days WHERE employee_id = ? AND work_date >= ? AND work_date <= ? AND status = 'approved'").bind(employeeId, from, to).all(),
    env.DB.prepare('SELECT date_time, event_type, ist_date FROM raw_punches WHERE employee_id = ? AND ist_date >= ? AND ist_date <= ? ORDER BY date_time').bind(employeeId, from, to).all(),
    env.DB.prepare('SELECT id, work_date, action, resolved_pairs_json FROM punch_corrections WHERE employee_id = ? AND work_date >= ? AND work_date <= ? ORDER BY id').bind(employeeId, from, to).all(),
  ]);
  const ctx = {
    rule: rule ? { ...rule, weekly_off_json: rule.weekly_off_json || '[1]' } : undefined,
    specials: specials.results || [],
    holidays: new Set((hol.results || []).map((h) => h.date)),
    holidayName: Object.fromEntries((hol.results || []).map((h) => [h.date, h.name])),
    leave: Object.fromEntries((leaves.results || []).map((l) => [l.work_date, l.leave_type || 'Approved'])),
    punchesByDate: {}, corrByDate: {},
  };
  for (const p of punches.results || []) (ctx.punchesByDate[p.ist_date] ||= []).push(p);
  for (const c of corr.results || []) ctx.corrByDate[c.work_date] = c; // last one wins (ORDER BY id)
  return ctx;
}

/** Resolve one day from raw punches + latest correction, then apply calendar rules. */
export function liveDay(ctx, date) {
  const eff = effectiveRule({ rule: ctx.rule, specials: ctx.specials, date, holidays: ctx.holidays });
  const c = ctx.corrByDate[date];
  const correction = c ? { action: c.action, pairs: JSON.parse(c.resolved_pairs_json) } : null;
  const day = resolveDay({ date, punches: ctx.punchesByDate[date] || [], policy: eff.policy, correction });
  const hasPunch = (day.pairs || []).length > 0;
  const holidayName = ctx.holidayName[date] || null;
  const out = { ...day, holidayName, leaveType: null, offReason: eff.offReason, ruleSource: eff.source, tolerance: eff.policy.graceMinutes };
  if (!hasPunch && !day.needsReview) {
    if (eff.offReason === 'HOLIDAY') out.status = 'HOLIDAY';
    else if (eff.offReason === 'WEEKLY_OFF') out.status = 'WEEKLY_OFF';
    else {
      // Working day with no punch = leave (approved leave, or unpunched counted as leave)
      out.status = 'LEAVE';
      out.leaveType = ctx.leave[date] || 'Not punched';
    }
  } else if (hasPunch && eff.offReason) {
    out.flags = [...(day.flags || []), eff.offReason === 'HOLIDAY' ? 'WORKED_ON_HOLIDAY' : 'WORKED_ON_WEEKLY_OFF'];
  }
  return out;
}

/** Every date in the requested window, capped at today (IST). */
export function windowDates(from, to) {
  const today = todayIst();
  const end = to && to < today ? to : today;
  return from && from <= end ? datesBetween(from, end) : [];
}
