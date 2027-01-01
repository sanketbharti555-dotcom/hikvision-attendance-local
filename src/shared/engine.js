/**
 * Pure, dependency-free punch resolution & attendance metrics engine.
 * Runs identically in Node (tests, local preview, importer) and Cloudflare Workers.
 *
 * KEY DESIGN RULE: EVENT_TYPE (38 / 75 / 104 / 76) is NOT a trusted IN/OUT flag —
 * real device logs contain different event types at the same second for the same person.
 * Direction is inferred from chronological order + shift-window heuristics.
 */

/**
 * Lunch plan for a shift. lunchMinutes === null/undefined → auto:
 * 60 min when the shift is 9 h or longer, otherwise 0. lunchStart defaults to 14:00.
 */
export function lunchPlan(shiftStart, shiftEnd, lunchMinutes = null, lunchStart = null) {
  const total = Math.max(0, timeToMinutes(shiftEnd) - timeToMinutes(shiftStart));
  const lunch = lunchMinutes === null || lunchMinutes === undefined || lunchMinutes === ''
    ? (total >= 540 ? 60 : 0) : Math.max(0, Number(lunchMinutes));
  const start = timeToMinutes(lunchStart || '14:00');
  return { total, lunch, net: total - lunch, start, end: start + lunch };
}

/**
 * Half-day band, from the NET expected hours (shift minus lunch):
 *   half = 50% of net hours, tolerance = ±10% of that half.
 * Example: 10:00–19:00 with 1 h lunch → net 480 min → half 240 min (4h), ±24 min → band 216–264 min (3h36m–4h24m).
 */
export function halfDayBand(shiftStart, shiftEnd, lunchMinutes = null, lunchStart = null) {
  const { net } = lunchPlan(shiftStart, shiftEnd, lunchMinutes, lunchStart);
  const half = net / 2;
  const tol = half * 0.10;
  return { net, half, min: Math.round(half - tol), max: Math.round(half + tol) };
}

export const DEFAULT_POLICY = Object.freeze({
  shiftStart: '10:00',      // HH:MM, Asia/Kolkata
  shiftEnd: '19:00',        // HH:MM, Asia/Kolkata
  graceMinutes: 15,         // late only if first IN > shiftStart + grace
  shortPunchSeconds: 120,   // <= 2 min IN->OUT is treated as an accidental double punch
  doubleOutMinutes: 10,     // an OUT within 10 min after a closed pair is an accidental double punch-out
  dedupeSeconds: 5,         // identical punches within 5 s are collapsed
  minOtMinutes: 30,         // OT recorded only when >= 30 min
  suggestedResume: '14:00', // default suggestion when a punch-in was forgotten
  istOffsetMinutes: 330,
});

export function secOfHms(hms) {
  const [h, m, s = 0] = String(hms).split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

export function timeToMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

export function minutesToTime(mins) {
  const m = Math.max(0, Math.round(mins)) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** Parse an ISO timestamp (with or without offset) into IST epoch ms + IST HH:MM:SS + IST date. */
export function toIST(iso) {
  if (!iso) return null;
  const s = String(iso).trim();
  let epoch;
  if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    epoch = Date.parse(s);
  } else {
    // Naive timestamp: already in IST
    epoch = Date.parse(`${s.replace(' ', 'T')}+05:30`);
  }
  if (Number.isNaN(epoch)) return null;
  const ist = new Date(epoch + 330 * 60 * 1000);
  const date = `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${String(ist.getUTCDate()).padStart(2, '0')}`;
  const time = `${String(ist.getUTCHours()).padStart(2, '0')}:${String(ist.getUTCMinutes()).padStart(2, '0')}:${String(ist.getUTCSeconds()).padStart(2, '0')}`;
  return { epoch, date, time, minuteOfDay: ist.getUTCHours() * 60 + ist.getUTCMinutes() };
}

/** Map device numeric IDs ("2.0", "47") to canonical employee IDs via an admin-owned map. */
export function normalizeEmployeeId(raw, idMap = {}) {
  const s = String(raw ?? '').trim();
  if (!s) return { employeeId: '', isNumeric: false };
  const numeric = /^\d+(\.0+)?$/.test(s);
  const key = numeric ? String(Number(s)) : s;
  if (numeric && idMap[key]) return { employeeId: idMap[key], isNumeric: true, mapped: true };
  return { employeeId: key, isNumeric: numeric, mapped: false };
}

export function dedupePunches(punches, dedupeSeconds = DEFAULT_POLICY.dedupeSeconds) {
  const sorted = punches
    .map((p) => ({ ...p, parsed: toIST(p.date_time ?? p.DATE_TIME) }))
    .filter((p) => p.parsed)
    .sort((a, b) => a.parsed.epoch - b.parsed.epoch);
  const out = [];
  for (const p of sorted) {
    const prev = out[out.length - 1];
    if (prev && (p.parsed.epoch - prev.parsed.epoch) / 1000 <= dedupeSeconds) continue;
    out.push(p);
  }
  return out;
}

/**
 * Resolve one employee-day.
 *
 * @param {Object} args
 * @param {Array}  args.punches    raw rows with date_time (ISO)
 * @param {string} args.date       YYYY-MM-DD (IST)
 * @param {Object} args.policy     overrides of DEFAULT_POLICY
 * @param {Object} args.correction optional confirmed decision { pairs: [{in,out}], action }
 * @returns {Object} resolved day with pairs, metrics, flags, confidence, needsReview
 */
export function resolveDay({ punches = [], date, policy = {}, correction = null, offDay = false }) {
  const cfg = { ...DEFAULT_POLICY, ...policy };
  const startMin = timeToMinutes(cfg.shiftStart);
  const endMin = timeToMinutes(cfg.shiftEnd);
  const clean = dedupePunches(punches, cfg.dedupeSeconds);

  if (clean.length === 0) {
    return {
      date, status: 'ABSENT', pairs: [], discarded: [], flags: [],
      confidence: 'high', needsReview: false, otEligible: false,
      firstIn: null, lastOut: null, workedMinutes: 0, breakMinutes: 0,
      lateByMinutes: 0, lateMinutes: 0, earlyMinutes: 0, otMinutes: 0,
      rawPunchCount: 0, suggestion: null,
    };
  }

  let pairs = [];
  const discarded = [];
  const flags = [];
  let needsReview = false;
  let suggestion = null;

  const asIso = (v) => {
    if (!v) return null;
    const s = String(v);
    return /^\d{2}:\d{2}(:\d{2})?$/.test(s) ? `${date}T${s.length === 5 ? `${s}:00` : s}+05:30` : s;
  };
  if (correction && Array.isArray(correction.pairs) && correction.pairs.length) {
    // Human-confirmed decision overrides auto-resolution completely.
    pairs = correction.pairs.map((p) => ({
      in: toIST(asIso(p.in)), out: toIST(asIso(p.out)),
    })).filter((p) => p.in && p.out && p.out.epoch > p.in.epoch)
      .map((p) => ({ in: p.in.time, out: p.out.time, inEpoch: p.in.epoch, outEpoch: p.out.epoch, minutes: (p.out.epoch - p.in.epoch) / 60000 }));
    flags.push('CONFIRMED_BY_USER');
    if (correction.action) flags.push(`RESOLVED_${correction.action}`);
  } else {
    let state = 'IN';
    let pendingIn = null;
    for (const p of clean) {
      if (state === 'IN') {
        // A punch right after a closed pair is an accidental extra OUT (not a new IN)
        const lastPair = pairs[pairs.length - 1];
        if (lastPair && (p.parsed.epoch - lastPair.outEpoch) / 60000 <= cfg.doubleOutMinutes) {
          flags.push('ACCIDENTAL_DOUBLE_PUNCH_OUT');
          discarded.push({ time: p.parsed.time, reason: 'double_out_after_pair' });
          continue;
        }
        pendingIn = p;
        state = 'OUT';
        continue;
      }
      const gapSec = (p.parsed.epoch - pendingIn.parsed.epoch) / 1000;
      if (gapSec <= cfg.shortPunchSeconds) {
        // Accidental/instant double punch: discard the short OUT, keep IN open.
        flags.push(pairs.length === 0 ? 'ACCIDENTAL_DOUBLE_PUNCH_OUT' : 'ACCIDENTAL_DOUBLE_PUNCH');
        discarded.push({ time: p.parsed.time, reason: 'short_punch' });
        continue; // state remains 'OUT', pendingIn stays open
      }
      pairs.push({
        in: pendingIn.parsed.time,
        out: p.parsed.time,
        inEpoch: pendingIn.parsed.epoch,
        outEpoch: p.parsed.epoch,
        minutes: gapSec / 60,
      });
      pendingIn = null;
      state = 'IN';
    }

    if (pendingIn) {
      const lastPair = pairs[pairs.length - 1];
      const nearShiftEnd = pendingIn.parsed.minuteOfDay >= endMin - 60;
      if (lastPair && nearShiftEnd) {
        // Classic missed punch-in: 10:00 IN, 13:00 OUT, 19:00 punch (no IN).
        // Suggest treating the trailing punch as final OUT and ask for one-time confirmation.
        flags.push('MISSING_PUNCH_IN');
        needsReview = true;
        suggestion = {
          action: 'MISSING_PUNCH_IN',
          description: 'A punch-out happened but the matching punch-in is missing. Confirm the time the employee returned.',
          suggestedResume: cfg.suggestedResume,
          suggestedPairs: [
            ...pairs.map((x) => ({ in: x.in, out: x.out })),
            { in: `${date}T${cfg.suggestedResume}:00+05:30`, out: `${date}T${pendingIn.parsed.time}+05:30` },
          ],
          trailingPunch: `${date}T${pendingIn.parsed.time}+05:30`,
        };
      } else {
        flags.push('INCOMPLETE_PUNCH');
        needsReview = true;
        suggestion = {
          action: 'INCOMPLETE_PUNCH',
          description: 'Single or unclosed punch — confirm the missing punch or mark the day.',
          trailingPunch: `${date}T${pendingIn.parsed.time}+05:30`,
        };
      }
    }
  }

  if (pairs.length === 0) {
    needsReview = true;
    if (!flags.length) flags.push('NO_VALID_PAIR');
  }

  const firstIn = pairs.length ? pairs[0].in : null;
  const lastOut = pairs.length ? pairs[pairs.length - 1].out : null;
  const rawMinutes = pairs.reduce((s, p) => s + p.minutes, 0);
  // Lunch deduction: only when punched work spans the whole lunch window (first IN ≤ lunch start, last OUT ≥ lunch end).
  // Lunch punched out/in in the gap is already excluded; any shortfall of the gap vs the lunch length is deducted.
  const plan = lunchPlan(cfg.shiftStart, cfg.shiftEnd, cfg.lunchMinutes ?? null, cfg.lunchStart ?? null);
  let lunchDeducted = 0;
  if (pairs.length && plan.lunch > 0) {
    const inMin = secOfHms(pairs[0].in) / 60;
    const outMin = secOfHms(pairs[pairs.length - 1].out) / 60;
    if (inMin <= plan.start && outMin >= plan.end) {
      const gap = pairs.slice(1).reduce((s, p, i) => s + (p.inEpoch - pairs[i].outEpoch) / 60000, 0);
      lunchDeducted = Math.max(0, plan.lunch - gap);
    }
  }
  const workedMinutes = Math.max(0, rawMinutes - lunchDeducted);
  const breakMinutes = pairs.length > 1
    ? pairs.slice(1).reduce((s, p, i) => s + (p.inEpoch - pairs[i].outEpoch) / 60000, 0)
    : 0;

  // Exact seconds, then the same grace for late AND early (floored to whole minutes)
  const secOf = (hms) => { const [h, m, s = 0] = String(hms).split(':').map(Number); return h * 3600 + m * 60 + s; };
  const startSec = startMin * 60, endSec = endMin * 60;
  const lateExact = firstIn ? Math.max(0, (secOf(firstIn) - startSec) / 60) : 0;
  const lateByMinutes = Math.floor(lateExact);
  const lateMinutes = offDay ? 0 : Math.max(0, Math.floor(lateExact - cfg.graceMinutes));
  const earlyExact = lastOut ? Math.max(0, (endSec - secOf(lastOut)) / 60) : 0;
  const earlyMinutes = (!offDay && lastOut) ? Math.max(0, Math.floor(earlyExact - cfg.graceMinutes)) : 0;

  // Overtime = sum of work intervals that extend past shift end, only when day is clean.
  let otMinutes = 0;
  const endEpoch = toIST(`${date}T${cfg.shiftEnd}:00+05:30`).epoch;
  for (const p of pairs) {
    if (p.outEpoch > endEpoch) {
      otMinutes += (p.outEpoch - Math.max(p.inEpoch, endEpoch)) / 60000;
    }
  }
  if (otMinutes > 0 && otMinutes < cfg.minOtMinutes) otMinutes = 0;
  const otEligible = !needsReview && otMinutes > 0;

  let status = offDay ? (pairs.length ? 'OFF_DAY_WORK' : 'OFF_DAY') : 'PRESENT';
  if (needsReview) status = 'REVIEW';
  else if (pairs.length === 0) status = 'ABSENT';
  else if (lateMinutes > 0 && earlyMinutes > 0) status = 'LATE + EARLY';
  else if (lateMinutes > 0) status = 'LATE';
  else if (earlyMinutes > 0) status = 'EARLY';
  // Half day: punched work inside the ±10% band around 50% of the shift's total hours counts as HALF_DAY.
  // Lunch is not deducted for half days. Outside this band, actual worked hours are counted.
  const hb = halfDayBand(cfg.shiftStart, cfg.shiftEnd, cfg.lunchMinutes ?? null, cfg.lunchStart ?? null);
  // The ±10% tolerance is limited to 2 half days per month (applied by applyHalfDayQuota).
  const halfCandidate = !!(!needsReview && pairs.length && workedMinutes >= hb.min && workedMinutes <= hb.max
      && ['PRESENT', 'LATE', 'EARLY', 'LATE + EARLY'].includes(status));
  if (otEligible && status === 'PRESENT') status = 'OVERTIME';
  const baseStatus = status; // status this day has if it does not use a half-day tolerance
  if (halfCandidate) status = 'HALF_DAY';

  const uniqueFlags = [...new Set(flags)];
  const confidence = needsReview ? 'low' : uniqueFlags.length ? 'medium' : 'high';

  return {
    date, status, pairs: pairs.map(({ in: i, out: o, minutes }) => ({ in: i, out: o, minutes: Math.round(minutes) })),
    discarded, flags: uniqueFlags, confidence, needsReview, otEligible,
    firstIn, lastOut, workedMinutes: Math.round(workedMinutes), breakMinutes: Math.round(breakMinutes),
    lateByMinutes, lateMinutes, earlyMinutes, otMinutes: otEligible ? Math.round(otMinutes) : 0,
    rawPunchCount: clean.length, suggestion,
    halfCandidate, baseStatus, netMinutes: plan.net,
  };
}

/** Aggregate resolved days into dashboard cards + percentages. */
/** Present-day weight: a HALF_DAY counts 0.5, any other worked day counts 1. */
const WORKED_STATUSES = ['PRESENT', 'LATE', 'EARLY', 'LATE + EARLY', 'OVERTIME', 'HALF_DAY', 'OFF_DAY_WORK'];
export const HALF_DAY_TOLERANCE_PER_MONTH = 2;

/**
 * The ±10% half-day tolerance is used for at most 2 half-day candidates per calendar month (earliest first).
 * Later candidates keep their normal status and count by actual hours (see hoursDaysOf / dayValueOf).
 * Idempotent: applying it again to its own output gives the same result.
 */
export function applyHalfDayQuota(days = [], perMonth = HALF_DAY_TOLERANCE_PER_MONTH) {
  const out = days.map((d) => ({ ...d }));
  const byMonth = new Map();
  out.forEach((d, idx) => {
    if (!d.halfCandidate) return;
    const m = String(d.date).slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(idx);
  });
  for (const idxs of byMonth.values()) {
    idxs.sort((a, b) => String(out[a].date).localeCompare(String(out[b].date)));
    idxs.forEach((idx, n) => {
      const d = out[idx];
      if (n < perMonth) { d.status = 'HALF_DAY'; d.quotaUsed = false; }
      else { d.status = d.baseStatus || 'PRESENT'; d.quotaUsed = true; }
    });
  }
  return out;
}

/** Counted value of one worked day for attendance: HALF_DAY = 0.5; a half-ish day past the quota = its actual hours ÷ net hours. */
export function dayValueOf(d) {
  if (d.status === 'HALF_DAY') return 0.5;
  if (d.quotaUsed && d.netMinutes) return Math.min(1, (d.workedMinutes || 0) / d.netMinutes);
  return 1;
}

/** Hours-based days = actual worked minutes ÷ net working minutes (per day, summed). Shown on the dashboard card. */
export function hoursDaysOf(days = []) {
  return days.filter((d) => WORKED_STATUSES.includes(d.status))
    .reduce((sum, d) => sum + (d.workedMinutes || 0) / (d.netMinutes || 480), 0);
}

/** Proper duty days = working days in the period (not weekly off, holiday, or leave). */
export function dutyDaysOf(days = []) {
  return days.filter((d) => !String(d.status).startsWith('OFF_DAY') && d.status !== 'LEAVE').length;
}

export function presentDaysOf(days = []) {
  return applyHalfDayQuota(days.filter((d) => WORKED_STATUSES.includes(d.status)))
    .reduce((sum, d) => sum + dayValueOf(d), 0);
}

export function summarizeDays(rawDays = []) {
  const days = applyHalfDayQuota(rawDays);
  const total = days.length;
  const present = presentDaysOf(days.filter((d) => !['ABSENT', 'REVIEW'].includes(d.status)));
  const halfDays = days.filter((d) => d.status === 'HALF_DAY').length;
  const late = days.filter((d) => d.lateMinutes > 0).length;
  const early = days.filter((d) => d.earlyMinutes > 0).length;
  const overtime = days.filter((d) => d.otEligible).length;
  const review = days.filter((d) => d.needsReview).length;
  const absent = days.filter((d) => d.status === 'ABSENT').length;
  const otMinutes = days.reduce((s, d) => s + (d.otMinutes || 0), 0);
  const workedMinutes = days.reduce((s, d) => s + (d.workedMinutes || 0), 0);
  const pct = (n) => (present ? Math.round((n / present) * 1000) / 10 : 0);

  return {
    totalDays: total, presentDays: present, halfDays, lateDays: late, earlyDays: early,
    overtimeDays: overtime, reviewDays: review, absentDays: absent,
    latePercent: pct(late), earlyPercent: pct(early), presentPercent: pct(present),
    overtimePercent: pct(overtime),
    approvedOtHours: Math.round((otMinutes / 60) * 10) / 10,
    avgWorkedHours: present ? Math.round((workedMinutes / present / 60) * 10) / 10 : 0,
    hoursDays: Math.round(hoursDaysOf(days) * 100) / 100,
    dutyDays: dutyDaysOf(days),
    halfDayToleranceUsed: days.filter((d) => d.halfCandidate && d.status === 'HALF_DAY').length,
  };
}

/** Group raw punches by IST date, resolving each day independently. */
export function resolveEmployeeRows({ employeeId, rows, policy = {}, corrections = {}, idMap = {} }) {
  const byDate = new Map();
  const anomalies = [];
  for (const r of rows) {
    const norm = normalizeEmployeeId(r.EMPLOYEE_ID ?? r.employee_id, idMap);
    if (norm.employeeId !== employeeId) continue;
    const parsed = toIST(r.DATE_TIME ?? r.date_time);
    if (!parsed) continue;
    if (!byDate.has(parsed.date)) byDate.set(parsed.date, []);
    byDate.get(parsed.date).push({ ...r, parsed });
    if (norm.isNumeric && !norm.mapped) {
      anomalies.push({ date: parsed.date, type: 'NUMERIC_ID', raw: r.EMPLOYEE_ID ?? r.employee_id });
    }
  }
  const days = [...byDate.keys()].sort().map((date) =>
    resolveDay({ date, punches: byDate.get(date), policy, correction: corrections[date] })
  );
  const quotaDays = applyHalfDayQuota(days);
  return { days: quotaDays, summary: summarizeDays(quotaDays), anomalies };
}
