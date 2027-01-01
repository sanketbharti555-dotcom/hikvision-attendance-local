/** Rule resolution, working-day calendar and performance scoring (pure, testable). */
import { timeToMinutes, DEFAULT_POLICY, presentDaysOf } from './engine.js';

export const DEFAULT_RULE = Object.freeze({
  punch_in: '10:00', punch_out: '19:00', tolerance_mode: 'duration',
  tolerance_minutes: 15, window_start: null, window_end: null,
  weekly_off_json: '[0]', // Sunday
  lunch_minutes: null, // null = auto (60 min if shift ≥ 9 h)
  lunch_start: null,   // null = 14:00
});

export const WEIGHTS = Object.freeze({ attendance: 40, punctuality: 25, efficiency: 20, kpi: 15 });

export function weekdayOf(date) {
  const [y, m, d] = String(date).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun
}

export function datesBetween(from, to) {
  const out = [];
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const cur = new Date(Date.UTC(fy, fm - 1, fd));
  const end = new Date(Date.UTC(ty, tm - 1, td));
  while (cur <= end && out.length < 400) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

/** Choose special timing (date > weekday) > employee rule > default policy. */
export function effectiveRule({ rule = DEFAULT_RULE, specials = [], date, holidays = new Set() }) {
  const wd = weekdayOf(date);
  const special = specials.find((s) => s.match_type === 'date' && s.specific_date === date)
    || specials.find((s) => s.match_type === 'weekday' && Number(s.weekday) === wd);
  const weeklyOff = JSON.parse(rule.weekly_off_json || '[0]');
  const isHoliday = holidays.has(date);
  const isWeeklyOff = weeklyOff.includes(wd);
  const isOffDay = isHoliday || isWeeklyOff;

  let shiftStart = rule.punch_in || DEFAULT_POLICY.shiftStart;
  let shiftEnd = rule.punch_out || DEFAULT_POLICY.shiftEnd;
  let grace = Number(rule.tolerance_minutes ?? 15);
  if (rule.tolerance_mode === 'window' && rule.window_start && rule.window_end) {
    shiftStart = rule.window_start;
    shiftEnd = rule.window_end;
    grace = 0;
  }
  if (special) {
    shiftStart = special.punch_in;
    shiftEnd = special.punch_out;
    grace = 0;
  }
  return {
    policy: { shiftStart, shiftEnd, graceMinutes: Math.max(0, grace), lunchMinutes: rule.lunch_minutes ?? null, lunchStart: rule.lunch_start || null },
    isOffDay, offReason: isHoliday ? 'HOLIDAY' : isWeeklyOff ? 'WEEKLY_OFF' : null,
    source: special ? (special.match_type === 'date' ? 'SPECIAL_DATE' : 'SPECIAL_WEEKDAY') : (rule.tolerance_mode === 'window' ? 'WINDOW_RULE' : 'RULE'),
    shiftStart, shiftEnd,
  };
}

export function workingDayCount({ from, to, rule = DEFAULT_RULE, holidays = new Set() }) {
  const weeklyOff = JSON.parse(rule.weekly_off_json || '[0]');
  return datesBetween(from, to).filter((d) => !holidays.has(d) && !weeklyOff.includes(weekdayOf(d))).length;
}

/** Transparent weighted performance score. Approved leave is neutral (not penalised). */
export function computePerformance(days = [], { workingDays = 0, leaveDays = 0, excusedDays = null, weights = WEIGHTS } = {}) {
  const normal = days.filter((d) => !d.status?.startsWith('OFF_DAY'));
  // HALF_DAY counts 0.5; only punched days count as present (approved LEAVE is never present)
  const present = presentDaysOf(normal.filter((d) => !['ABSENT', 'REVIEW'].includes(d.status)));
  const late = normal.filter((d) => d.lateMinutes > 0).length;
  const early = normal.filter((d) => d.earlyMinutes > 0).length;
  const otMinutes = normal.reduce((s, d) => s + (d.otMinutes || 0), 0);
  // excusedDays = approved leave only; un-punched working days stay in the denominator
  const effectiveDenom = Math.max(1, workingDays - (excusedDays ?? leaveDays));
  const attendance = Math.min(100, (present / effectiveDenom) * 100);
  const punctuality = present ? Math.max(0, 100 - (late / present) * 100) : 0;
  const efficiency = present ? Math.max(0, 100 - (early / present) * 100) : 0;
  const kpi = Math.min(100, (otMinutes / 60) * 10 + (present ? 70 : 0));
  const totalWeights = weights.attendance + weights.punctuality + weights.efficiency + weights.kpi;
  const finalScore = Math.round(((attendance * weights.attendance + punctuality * weights.punctuality +
    efficiency * weights.efficiency + kpi * weights.kpi) / totalWeights) * 10) / 10;
  return {
    presentDays: present, lateDays: late, earlyDays: early, leaveDays,
    workingDays, attendance: Math.round(attendance * 10) / 10,
    punctuality: Math.round(punctuality * 10) / 10,
    efficiency: Math.round(efficiency * 10) / 10,
    kpi: Math.round(kpi * 10) / 10,
    totalPoints: Math.round((attendance + punctuality + efficiency + kpi) * 10) / 10,
    normalizedScore: finalScore, finalScore,
  };
}

/** Human-readable ranking formula. Served to both the admin and employee dashboards (single source of truth). */
export function rankingFormula() {
  const w = WEIGHTS;
  return {
    weights: { attendance: w.attendance, punctuality: w.punctuality, efficiency: w.efficiency, kpi: w.kpi },
    steps: [
      `Attendance % = present days ÷ (working days − approved leave) × 100 (capped at 100). Half day = 0.5 present day; a half day is net hours ÷ 2 ±10%, allowed for 2 days per month. Later half-ish days count their actual hours.`,
      `Punctuality % = 100 − (late days ÷ present days × 100). Late = arrived after shift start + 5 min tolerance.`,
      `Efficiency % = 100 − (early-leave days ÷ present days × 100). Early = left before shift end − 5 min tolerance.`,
      `KPI = approved OT hours × 10 + 70 (if any present day), capped at 100.`,
      `Final score = (Attendance × ${w.attendance} + Punctuality × ${w.punctuality} + Efficiency × ${w.efficiency} + KPI × ${w.kpi}) ÷ ${w.attendance + w.punctuality + w.efficiency + w.kpi}.`,
      `Rank = position by Final score (highest first) for the selected month or year.`,
    ],
  };
}
