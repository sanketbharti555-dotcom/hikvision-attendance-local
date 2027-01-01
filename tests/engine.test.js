import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDay, resolveEmployeeRows, summarizeDays, normalizeEmployeeId, toIST } from '../src/shared/engine.js';

const D = '2026-01-22';
const p = (t) => ({ date_time: `${D}T${t}+05:30`, event_type: '38.0' });

test('IST timestamp parsing handles offsets and naive strings', () => {
  const a = toIST('2026-01-22T04:00:00Z');
  assert.equal(a.date, '2026-01-22');
  assert.equal(a.time, '09:30:00');
  assert.equal(toIST('2026-01-22 10:05:22').time, '10:05:22');
});

test('event types are ignored for direction; order decides IN/OUT', () => {
  const day = resolveDay({ date: D, punches: [
    { date_time: `${D}T10:00:00+05:30`, event_type: '38.0' },
    { date_time: `${D}T19:00:00+05:30`, event_type: '104.0' },
  ]});
  assert.equal(day.pairs.length, 1);
  assert.deepEqual(day.pairs[0], { in: '10:00:00', out: '19:00:00', minutes: 540 });
  assert.equal(day.status, 'PRESENT');
});

test('accidental double punch-out within 1 minute is discarded (user example 1)', () => {
  const day = resolveDay({ date: D, punches: [p('10:00:00'), p('10:01:00'), p('19:00:00')] });
  assert.equal(day.pairs.length, 1);
  assert.deepEqual(day.pairs[0], { in: '10:00:00', out: '19:00:00', minutes: 540 });
  assert.ok(day.flags.includes('ACCIDENTAL_DOUBLE_PUNCH_OUT'));
  assert.equal(day.needsReview, false);
});

test('missed punch-in at 13:00 OUT then 19:00 punch is flagged for one-time confirmation (user example 2)', () => {
  const day = resolveDay({ date: D, punches: [p('10:00:00'), p('13:00:00'), p('19:00:00')] });
  assert.ok(day.flags.includes('MISSING_PUNCH_IN'));
  assert.equal(day.needsReview, true);
  assert.equal(day.status, 'REVIEW');
  assert.equal(day.otEligible, false);
  assert.equal(day.suggestion.action, 'MISSING_PUNCH_IN');
  assert.equal(day.suggestion.suggestedPairs.length, 2);

  const corrected = resolveDay({
    date: D, punches: [p('10:00:00'), p('13:00:00'), p('19:00:00')],
    correction: { action: 'MISSING_PUNCH_IN', pairs: day.suggestion.suggestedPairs },
  });
  assert.equal(corrected.needsReview, false);
  assert.equal(corrected.pairs.length, 2);
  assert.equal(corrected.otEligible, false); // 19:00 == shift end, so no OT
  assert.equal(corrected.otMinutes, 0);
});

test('late, early and overtime are computed from shift window', () => {
  const late = resolveDay({ date: D, punches: [p('10:45:00'), p('19:00:00')] });
  assert.equal(late.lateByMinutes, 45);
  assert.equal(late.lateMinutes, 30); // 15 min grace
  assert.equal(late.status, 'LATE');

  const early = resolveDay({ date: D, punches: [p('09:30:00'), p('18:00:00')] });
  assert.equal(early.earlyMinutes, 45); // 60 min early minus 15 min grace (same grace rule as late)
  assert.equal(early.status, 'EARLY');

  const ot = resolveDay({ date: D, punches: [p('09:50:00'), p('20:30:00')] });
  assert.equal(ot.otMinutes, 90);
  assert.equal(ot.otEligible, true);
  assert.equal(ot.status, 'OVERTIME');
});

test('multiple valid IN/OUT pairs sum worked time and detect breaks', () => {
  const day = resolveDay({ date: D, punches: [p('09:55:00'), p('13:00:00'), p('14:00:00'), p('19:00:00')] });
  assert.equal(day.pairs.length, 2);
  assert.equal(day.workedMinutes, 485); // 185 + 300
  assert.equal(day.breakMinutes, 60);
});

test('duplicate punches within 5 seconds are collapsed', () => {
  const day = resolveDay({ date: D, punches: [p('10:05:22'), p('10:05:24'), p('19:00:00')] });
  assert.equal(day.rawPunchCount, 2);
  assert.equal(day.pairs.length, 1);
});

test('numeric device IDs normalize via mapping and flag unmapped ones', () => {
  assert.equal(normalizeEmployeeId('2.0', { '2': 'TPC0000AA' }).employeeId, 'TPC0000AA');
  assert.equal(normalizeEmployeeId('47.0').employeeId, '47');
  const res = resolveEmployeeRows({
    employeeId: '2',
    rows: [{ EMPLOYEE_ID: '2.0', NAME: 'SAMPLE EMPLOYEE', DATE_TIME: `${D}T10:00:00+05:30` }],
  });
  assert.equal(res.days[0].status, 'REVIEW');
  assert.ok(res.anomalies.some((a) => a.type === 'NUMERIC_ID'));
});

test('monthly summary percentages and OT hours', () => {
  const days = [
    resolveDay({ date: '2026-01-01', punches: [
      { date_time: '2026-01-01T10:00:00+05:30' },
      { date_time: '2026-01-01T20:00:00+05:30' },
    ] }),
    resolveDay({ date: '2026-01-02', punches: [{ date_time: '2026-01-02T10:40:00+05:30' }, { date_time: '2026-01-02T19:00:00+05:30' }] }),
  ];
  const s = summarizeDays(days);
  assert.equal(s.presentDays, 2);
  assert.equal(s.lateDays, 1);
  assert.equal(s.latePercent, 50);
  assert.equal(s.approvedOtHours, 1);
});
test('lunch deduction for a full day and for a gap punch', () => {
  const D = '2026-12-07';
  assert.equal(resolveDay({ date: D, punches: [p('10:00:00'), p('19:00:00')] }).workedMinutes, 480);
  assert.equal(resolveDay({ date: D, punches: [p('10:00:00'), p('13:30:00'), p('14:30:00'), p('19:00:00')] }).workedMinutes, 480);
});

test('half day band 216–264 min (9h shift, 1h lunch)', () => {
  const D = '2026-12-07';
  const st = (a, b) => resolveDay({ date: D, punches: [p(a), p(b)] }).status;
  assert.equal(st('15:00:00', '19:00:00'), 'HALF_DAY');
  assert.notEqual(st('15:00:00', '18:35:00'), 'HALF_DAY');
  assert.equal(st('15:00:00', '18:36:00'), 'HALF_DAY');
  assert.equal(st('15:00:00', '19:24:00'), 'HALF_DAY');
  assert.notEqual(st('15:00:00', '19:25:00'), 'HALF_DAY');
});
test('lunch deduction for a full day and for a gap punch', () => {
  const D = '2026-12-07';
  assert.equal(resolveDay({ date: D, punches: [p('10:00:00'), p('19:00:00')] }).workedMinutes, 480);
  assert.equal(resolveDay({ date: D, punches: [p('10:00:00'), p('13:30:00'), p('14:30:00'), p('19:00:00')] }).workedMinutes, 480);
});
