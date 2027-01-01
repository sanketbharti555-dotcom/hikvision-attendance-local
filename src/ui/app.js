const $ = (id) => document.getElementById(id);
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
// ---------- Loading feedback: animated bar + expected time (learned from past runs) ----------
// Accepts 'HH:MM', 'HH:MM:SS' or a full ISO timestamp
const hmOf = (v) => { const s = String(v || ''); return /^\d{2}:\d{2}/.test(s) && s.length <= 8 ? s.slice(0, 5) : s.slice(11, 16); };
const DEFAULT_EST = { '/api/performance': 6000, '/api/employee': 2000, '/api/dashboard': 1500, '/api/day': 800, '/api/review-request': 1500 };
const LOAD_LABEL = { '/api/performance': 'Calculating ranking', '/api/employee': 'Calculating attendance', '/api/dashboard': 'Loading dashboard', '/api/day': 'Loading day', '/api/login': 'Signing in', '/api/review-request': 'Sending request', '/api/corrections': 'Saving', '/api/flush-writeback': 'Writing to Sheet' };
const estKey = (p) => `hv_est:${p.split('?')[0]}`;
const estFor = (p) => Number(localStorage.getItem(estKey(p))) || DEFAULT_EST[p.split('?')[0]] || 2000;
const learn = (p, ms) => { const k = estKey(p); const old = Number(localStorage.getItem(k)) || ms; localStorage.setItem(k, String(Math.round(old * 0.6 + ms * 0.4))); };
let loadingCount = 0, loadTimer = null, loadTick = null;
function ensureLoader() {
  let el = document.getElementById('loadBar');
  if (!el) {
    el = document.createElement('div');
    el.id = 'loadBar'; el.className = 'load-bar'; el.hidden = true;
    el.innerHTML = '<div class="load-track"><div class="load-fill"></div></div><div class="load-text"><span class="spinner"></span><span id="loadLabel"></span></div>';
    document.body.appendChild(el);
  }
  return el;
}
function startLoading(path) {
  loadingCount++;
  const el = ensureLoader();
  const label = LOAD_LABEL[path.split('?')[0]] || 'Loading';
  const est = estFor(path), t0 = performance.now();
  clearTimeout(loadTimer);
  loadTimer = setTimeout(() => {
    el.hidden = false;
    clearInterval(loadTick);
    loadTick = setInterval(() => {
      const el2 = (performance.now() - t0) / 1000, rem = Math.max(0, est / 1000 - el2);
      document.getElementById('loadLabel').textContent = `${label}… ${rem > 0.2 ? `about ${rem.toFixed(0) || 1}s left` : 'almost done'} (${el2.toFixed(1)}s)`;
    }, 200);
  }, 250);
  return { t0, path };
}
function endLoading({ t0, path }) {
  learn(path, performance.now() - t0);
  loadingCount = Math.max(0, loadingCount - 1);
  if (loadingCount === 0) { clearTimeout(loadTimer); clearInterval(loadTick); const el = document.getElementById('loadBar'); if (el) el.hidden = true; }
}
const api = async (path, opts = {}) => {
  const h = startLoading(path);
  try {
    const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  } finally { endLoading(h); }
};
const fmtMin = (m) => `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
const badgeClass = (s) => (s === 'PRESENT' || s === 'OVERTIME' ? 'good' : s === 'ABSENT' ? 'bad' : 'warn');
const pad = (n) => String(n).padStart(2, '0');

let currentUser = null;
let currentDays = [];
let activeFilter = null;
let defaultYear = 2026;
let defaultMonth = 12;
let initialized = false;

const CARD_DEFS = [
  { key: 'present', label: 'Present Days', tone: '#34d399', glow: 'rgba(52,211,153,.22)', suffix: '',
    value: (s) => s.presentDays, hint: (s) => `${s.presentPercent}% of worked days`,
    progress: (s) => s.presentPercent, match: (d) => !['ABSENT', 'REVIEW'].includes(d.status) },
  { key: 'late', label: 'Late Days', tone: '#f87171', glow: 'rgba(248,113,113,.22)', suffix: '',
    value: (s) => s.lateDays, hint: (s) => `${s.latePercent}% late rate`,
    progress: (s) => s.latePercent, match: (d) => d.lateMinutes > 0 },
  { key: 'early', label: 'Early Days', tone: '#fbbf24', glow: 'rgba(251,191,36,.22)', suffix: '',
    value: (s) => s.earlyDays, hint: (s) => `${s.earlyPercent}% early rate`,
    progress: (s) => s.earlyPercent, match: (d) => d.earlyMinutes > 0 },
  { key: 'ot', label: 'Overtime Days', tone: '#38bdf8', glow: 'rgba(56,189,248,.22)', suffix: '',
    value: (s) => s.overtimeDays, hint: (s) => `${s.overtimePercent}% of worked days`,
    progress: (s) => s.overtimePercent, match: (d) => d.otEligible },
  { key: 'approvedOt', label: 'Approved OT', tone: '#a78bfa', glow: 'rgba(167,139,250,.22)', suffix: 'h',
    value: (s) => s.approvedOtHours, hint: () => 'Approved hours only',
    progress: (s) => Math.min(100, s.approvedOtHours * 5), match: (d) => d.otEligible && d.otMinutes > 0 },
  { key: 'avg', label: 'Avg Worked', tone: '#38bdf8', glow: 'rgba(56,189,248,.18)', suffix: 'h/d',
    value: (s) => s.avgWorkedHours, hint: () => 'Per present day',
    progress: (s) => Math.min(100, (s.avgWorkedHours / 9) * 100), match: () => true },
  { key: 'review', label: 'Needs Review', tone: '#fb923c', glow: 'rgba(251,146,60,.22)', suffix: '',
    value: (s) => s.reviewDays, hint: () => 'Tap to confirm punches',
    progress: (s) => (s.totalDays ? (s.reviewDays / s.totalDays) * 100 : 0), match: (d) => d.needsReview },
  { key: 'absent', label: 'Leave', tone: '#f87171', glow: 'rgba(248,113,113,.18)', suffix: '',
    value: (s) => s.leaveDays || 0, hint: () => 'Approved or not punched',
    progress: (s) => (s.totalDays ? ((s.leaveDays || 0) / s.totalDays) * 100 : 0), match: (d) => d.status === 'LEAVE' },
  { key: 'halfDays', label: 'Half Days', tone: '#34d399', glow: 'rgba(52,211,153,.18)', suffix: '',
    value: (s) => s.halfDays || 0, hint: (s) => `Tolerance used ${s.halfDayToleranceUsed || 0}/2 this month`,
    progress: (s) => (s.totalDays ? ((s.halfDays || 0) / s.totalDays) * 100 : 0), match: (d) => d.status === 'HALF_DAY' },
  { key: 'hoursDays', label: 'Hours-Based Days', tone: '#38bdf8', glow: 'rgba(56,189,248,.18)', suffix: '',
    value: (s) => Number(s.hoursDays || 0).toFixed(2), hint: () => 'Actual hours ÷ net working hours',
    progress: (s) => (s.dutyDays ? Math.min(100, ((s.hoursDays || 0) / s.dutyDays) * 100) : 0), match: (d) => (d.workedMinutes || 0) > 0 },
  { key: 'dutyDays', label: 'Proper Duty Days', tone: '#a78bfa', glow: 'rgba(167,139,250,.18)', suffix: '',
    value: (s) => s.dutyDays || 0, hint: () => 'Working days in this period',
    progress: () => 100, match: (d) => !String(d.status).startsWith('OFF_DAY') && d.status !== 'LEAVE' },
];

function animateNumber(el, target, suffix = '') {
  const from = Number(el.dataset.val || 0);
  el.dataset.val = target;
  const decimals = Number.isInteger(target) ? 0 : 1;
  const start = performance.now();
  const dur = 500;
  const step = (now) => {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    const v = from + (target - from) * eased;
    el.textContent = `${v.toFixed(decimals)}${suffix}`;
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function populateYears() {
  const nowY = new Date().getFullYear();
  const years = [];
  for (let y = Math.min(defaultYear, nowY) - 1; y <= Math.max(defaultYear, nowY) + 1; y++) years.push(y);
  $('yearSelect').innerHTML = years.map((y) => `<option value="${y}">${y}</option>`).join('');
  $('yearSelect').value = String(defaultYear);
  $('monthSelect').innerHTML = MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('');
  $('monthSelect').value = String(defaultMonth);
}

function populateWeeks() {
  const year = Number($('yearSelect').value);
  const month = Number($('monthSelect').value);
  const lastDay = new Date(year, month, 0).getDate();
  const weeks = [];
  for (let start = 1; start <= lastDay; start += 7) {
    const end = Math.min(lastDay, start + 6);
    weeks.push({ from: `${year}-${pad(month)}-${pad(start)}`, to: `${year}-${pad(month)}-${pad(end)}`,
      label: `W${weeks.length + 1} · ${pad(start)}–${pad(end)} ${MONTHS[month - 1].slice(0, 3)}` });
  }
  $('weekSelect').innerHTML = weeks.map((w, i) => `<option value="${i}">${w.label}</option>`).join('');
  return weeks;
}

function syncControls() {
  const mode = $('modeSelect').value;
  $('yearSelect').hidden = false;
  $('monthSelect').hidden = mode === 'yearly';
  $('weekSelect').hidden = mode !== 'weekly';
  if (mode === 'weekly') populateWeeks();
}

function currentQuery() {
  const mode = $('modeSelect').value;
  const year = $('yearSelect').value;
  const month = $('monthSelect').value;
  if (mode === 'yearly') return `year=${year}`;
  if (mode === 'weekly') {
    const weeks = populateWeeks();
    const w = weeks[Number($('weekSelect').value) || 0];
    return `from=${w.from}&to=${w.to}`;
  }
  return `month=${year}-${pad(month)}`;
}

async function login(e) {
  e.preventDefault();
  $('loginError').hidden = true;
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ employeeId: $('employeeId').value, password: $('password').value || undefined }),
    });
    currentUser = data.user;
    await boot();
  } catch (err) {
    $('loginError').textContent = err.message;
    $('loginError').hidden = false;
  }
}

async function boot() {
  const me = await api('/api/me');
  currentUser = me.user;
  $('loginView').hidden = true;
  $('appView').hidden = false;
  $('userName').textContent = me.user.name;
  $('userMeta').textContent = `${me.user.employee_id} · ${me.department?.DepartmentName || 'No department'} · ${me.user.role}`;
  $('userAvatar').textContent = me.user.name.split(' ').map((x) => x[0]).slice(0, 2).join('').toUpperCase();
  const probe = await api('/api/dashboard');
  if (probe.available?.maxDate) {
    const [y, m] = probe.available.maxDate.split('-').map(Number);
    defaultYear = y; defaultMonth = m;
  }
  if (!initialized) { populateYears(); initialized = true; }
  syncControls();
  await loadDashboard();
}

async function loadDashboard() {
  const { summary, days, performance, formula } = await api(`/api/dashboard?${currentQuery()}`);
  currentSummary = summary;
  currentDays = days;
  renderCards(summary, days);
  renderChart(summary);
  renderReport();
  renderReview(days);
  renderPerformance(performance, formula);
}

function renderPerformance(p, formula) {
  $('perfCard').hidden = !p;
  if (!p) return;
  const tiles = [['Final score', p.finalScore, 'var(--accent)'], ['Attendance', `${p.attendance}%`, 'var(--good)'],
    ['Punctuality', `${p.punctuality}%`, 'var(--warn)'], ['Efficiency', `${p.efficiency}%`, 'var(--violet)'], ['KPI', p.kpi, 'var(--bad)']];
  $('perfGrid').innerHTML = tiles.map(([k, v, c]) => `<div class="perf-tile"><span class="muted small">${k}</span><strong style="color:${c}">${v}</strong></div>`).join('');
  $('perfRange').textContent = `· working days ${p.workingDays} · present ${p.presentDays} · leave ${p.leaveDays}`;
  if (formula) $('formulaSteps').innerHTML = formula.steps.map((t) => `<li>${t}</li>`).join('');
}

function sparkBars(days, def) {
  const buckets = 7;
  const counts = Array(buckets).fill(0);
  days.forEach((d, i) => { if (def.match(d)) counts[Math.min(buckets - 1, Math.floor((i / Math.max(1, days.length)) * buckets))]++; });
  const max = Math.max(1, ...counts);
  return counts.map((c) => `<i style="height:${Math.max(10, (c / max) * 100)}%"></i>`).join('');
}

function renderCards(s, days) {
  $('cards').innerHTML = CARD_DEFS.map((def, i) => {
    const value = def.value(s);
    return `<div class="stat ${activeFilter === def.key ? 'active' : ''}" data-key="${def.key}" style="--i:${i};--tone:${def.tone};--glow:${def.glow}" tabindex="0" role="button" aria-label="${def.label}: ${value}">
      <div class="lbl">${def.label}</div>
      <div class="num" data-val="0">0</div>
      <div class="sub">${def.hint(s)}</div>
      <div class="spark">${sparkBars(days, def)}</div>
      <div class="progress"><b style="width:0"></b></div>
    </div>`;
  }).join('');

  $('cards').querySelectorAll('.stat').forEach((card, i) => {
    const def = CARD_DEFS[i];
    animateNumber(card.querySelector('.num'), def.value(s), def.suffix);
    setTimeout(() => { card.querySelector('.progress b').style.width = `${Math.min(100, Math.max(0, def.progress(s)))}%`; }, 120 + i * 40);
    const toggle = () => { activeFilter = activeFilter === def.key ? null : def.key; renderCards(s, days); renderReport(); };
    card.addEventListener('click', () => { if (!dragMoved) toggle(); });
    card.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); } });
  });
  renderDots();
  renderFilterChip();
}

function renderDots() {
  const cards = $('cards');
  const maxScroll = Math.max(1, cards.scrollWidth - cards.clientWidth);
  const dots = Math.max(1, Math.ceil(cards.scrollWidth / 232) - Math.floor(cards.clientWidth / 232) + 1);
  $('cardDots').innerHTML = Array.from({ length: Math.min(8, dots) }, (_, i) =>
    `<button type="button" data-i="${i}" class="${i === 0 ? 'on' : ''}" aria-label="Card page ${i + 1}"></button>`).join('');
  $('cardDots').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    cards.scrollTo({ left: (Number(b.dataset.i) / Math.min(8, dots)) * maxScroll, behavior: 'smooth' });
  }));
  const onScroll = () => {
    const idx = Math.round((cards.scrollLeft / maxScroll) * (Math.min(8, dots) - 1));
    $('cardDots').querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', i === idx));
  };
  cards.onscroll = onScroll;
}

function renderFilterChip() {
  const chip = $('filterChip');
  if (!activeFilter) { chip.hidden = true; return; }
  const def = CARD_DEFS.find((d) => d.key === activeFilter);
  chip.hidden = false;
  chip.innerHTML = `Showing: <strong>${def.label}</strong> <button type="button" id="clearFilter">Clear ×</button>`;
  $('clearFilter').onclick = () => { activeFilter = null; renderCards(currentSummary, currentDays); renderReport(); };
}

let currentSummary = null;

function renderReport() {
  const def = CARD_DEFS.find((d) => d.key === activeFilter);
  const days = def ? currentDays.filter(def.match) : currentDays;
  $('reportCount').textContent = def ? `(${days.length} ${def.label})` : `(${days.length} days)`;
  $('reportBody').innerHTML = days.map((d) => `
    <tr>
      <td>${d.date}</td>
      <td><span class="badge ${badgeClass(d.status)}">${d.status}</span></td>
      <td>${d.firstIn || '—'}</td><td>${d.lastOut || '—'}</td>
      <td>${fmtMin(d.workedMinutes)}</td>
      <td>${d.lateMinutes ? `${d.lateMinutes}m` : '—'}</td>
      <td>${d.earlyMinutes ? `${d.earlyMinutes}m` : '—'}</td>
      <td>${d.otMinutes ? fmtMin(d.otMinutes) : '—'}</td>
      <td><button type="button" data-date="${d.date}">View</button></td>
    </tr>`).join('') || '<tr><td colspan="9" class="muted">No records in this period.</td></tr>';
  $('reportBody').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showDay(b.dataset.date)));
}

function renderChart(s) {
  const bars = [
    ['Late', s.latePercent, '#f87171'], ['Early', s.earlyPercent, '#fbbf24'],
    ['Present', s.presentPercent, '#34d399'], ['Overtime', s.overtimePercent, '#38bdf8'],
  ];
  $('chart').innerHTML = bars.map(([l, v, c]) =>
    `<div class="bar-col"><div class="bar" data-h="${Math.max(4, v)}" style="background:linear-gradient(180deg,${c},${c}55)"></div><strong>${v}%</strong><span class="muted small">${l}</span></div>`
  ).join('');
  requestAnimationFrame(() => $('chart').querySelectorAll('.bar').forEach((b) => { b.style.height = `${b.dataset.h}%`; }));
}

function renderReview(days) {
  const pending = days.filter((d) => d.needsReview);
  $('reviewList').innerHTML = pending.length
    ? pending.map((d) => `<div class="review-item"><span><strong>${d.date}</strong> <span class="muted small">${d.flags.join(', ')}</span></span><button type="button" data-date="${d.date}">Review</button></div>`).join('')
    : '<p class="muted">No pending items 🎉</p>';
  $('reviewList').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showDay(b.dataset.date)));
}

async function showDay(date) {
  const { day, punches } = await api(`/api/day?date=${date}`);
  $('dayDetail').hidden = false;
  $('detailDate').textContent = date;
  $('timeline').innerHTML = punches.map((p, i) => `<div class="punch" style="animation-delay:${i * 40}ms">#${i + 1} · ${p.date_time.slice(11, 19)} · event ${p.event_type}</div>`).join('');
  const box = $('suggestionBox');
  if (day.suggestion) {
    box.hidden = false;
    $('suggestionText').textContent = day.suggestion.description || 'Confirm this day.';
    const pairs = day.suggestion.suggestedPairs || [];
    $('suggestedPairs').innerHTML = pairs.map((pr, i) => `
      <div class="pair-row"><span>Pair ${i + 1}</span>
        <input data-i="${i}" data-k="in" value="${hmOf(pr.in)}" aria-label="In time" />
        <span>→</span>
        <input data-i="${i}" data-k="out" value="${hmOf(pr.out)}" aria-label="Out time" />
      </div>`).join('');
    $('requestReviewBtn').onclick = () => openReview(date, day);
    $('confirmBtn').onclick = async () => {
      const edited = pairs.map((pr, i) => {
        const inn = $('suggestedPairs').querySelector(`input[data-i="${i}"][data-k="in"]`).value;
        const out = $('suggestedPairs').querySelector(`input[data-i="${i}"][data-k="out"]`).value;
        return { in: `${date}T${inn}:00+05:30`, out: `${date}T${out}:00+05:30` };
      });
      await api('/api/corrections', { method: 'POST', body: JSON.stringify({ date, action: day.suggestion.action, pairs: edited }) });
      await loadDashboard();
      await showDay(date);
    };
  } else box.hidden = true;
  $('otRequestBtn').hidden = !(day.otEligible && day.otMinutes > 0);
  $('otRequestBtn').onclick = async () => {
    await api('/api/overtime/request', { method: 'POST', body: JSON.stringify({ date }) });
    alert('OT approval requested.');
  };
  $('dayDetail').scrollIntoView({ behavior: 'smooth' });
}

// ---------- Review request modal ----------
let rvRows = [], rvDate = '', rvNoteTouched = false;
const hm = (iso) => hmOf(iso);
const isoAt = (date, t) => (t ? `${date}T${t}:00+05:30` : null);
function rvAutoNote() {
  const parts = rvRows.filter((r) => r.in || r.out).map((r, i) => `Pair ${i + 1}: IN ${r.in || '—'} · OUT ${r.out || '—'}`);
  const detail = parts.length ? ` ${parts.join('; ')}.` : ' No punch times entered yet.';
  return `${$('rvType').value} on ${rvDate}.${detail} Employee requests admin confirmation.`;
}
function rvRender() {
  $('rvPairs').innerHTML = rvRows.map((r, i) => `
    <div class="pair-row"><span>Pair ${i + 1}</span>
      <input data-i="${i}" data-k="in" type="time" value="${r.in}" aria-label="IN time" />
      <span>→</span>
      <input data-i="${i}" data-k="out" type="time" value="${r.out}" aria-label="OUT time" />
      <button type="button" data-rm="${i}" class="ghost" title="Remove">✕</button>
    </div>`).join('') || '<p class="muted small">No punches. Add a pair with the times you want reviewed.</p>';
  $('rvPairs').querySelectorAll('input').forEach((el) => el.oninput = () => {
    rvRows[+el.dataset.i][el.dataset.k] = el.value; if (!rvNoteTouched) $('rvNote').value = rvAutoNote();
  });
  $('rvPairs').querySelectorAll('[data-rm]').forEach((b) => b.onclick = () => { rvRows.splice(+b.dataset.rm, 1); rvRender(); if (!rvNoteTouched) $('rvNote').value = rvAutoNote(); });
}
function openReview(date, day) {
  rvDate = date;
  const base = day.suggestion?.suggestedPairs?.length ? day.suggestion.suggestedPairs : (day.pairs || []);
  rvRows = base.map((p) => ({ in: hm(p.in), out: hm(p.out) }));
  if (!rvRows.length) rvRows = [{ in: '', out: '' }];
  $('rvDate').textContent = date;
  $('rvCurrent').textContent = (day.pairs || []).length ? day.pairs.map((p) => `${hm(p.in)}→${hm(p.out)}`).join(', ') : 'none';
  $('rvType').value = day.suggestion ? 'Missing punch' : 'Other';
  rvNoteTouched = false; $('rvError').hidden = true; $('rvSubmit').disabled = false;
  rvRender(); $('rvNote').value = rvAutoNote();
  $('reviewModal').hidden = false;
}
$('rvType').onchange = () => { if (!rvNoteTouched) $('rvNote').value = rvAutoNote(); };
$('rvNote').oninput = () => { rvNoteTouched = true; };
$('rvAddPair').onclick = () => { rvRows.push({ in: '', out: '' }); rvRender(); };
$('rvCancel').onclick = () => { $('reviewModal').hidden = true; };
$('reviewModal').addEventListener('click', (e) => { if (e.target.id === 'reviewModal') $('reviewModal').hidden = true; });
$('reviewForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pairs = rvRows.filter((r) => r.in || r.out).map((r) => ({ in: isoAt(rvDate, r.in), out: isoAt(rvDate, r.out) }));
  if (!pairs.length) { $('rvError').textContent = 'Add at least one IN or OUT time.'; $('rvError').hidden = false; return; }
  $('rvSubmit').disabled = true;
  try {
    await api('/api/review-request', { method: 'POST', body: JSON.stringify({ date: rvDate, pairs, type: $('rvType').value, note: $('rvNote').value.trim() }) });
    $('reviewModal').hidden = true;
    $('requestReviewBtn').textContent = 'Request Sent ✓'; $('requestReviewBtn').disabled = true;
    alert('Sent to Admin Review Queue.');
  } catch (err) {
    $('rvError').textContent = `Could not send: ${err.message}`; $('rvError').hidden = false; $('rvSubmit').disabled = false;
  }
});

// ---------- Theme ----------
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('hv_theme', t);
  $('themeBtn').textContent = t === 'light' ? '🌙 Dark' : '☀️ Light';
}
$('themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
applyTheme(localStorage.getItem('hv_theme') === 'light' ? 'light' : 'dark');

// ---------- Carousel drag / arrows ----------
let dragStart = 0, dragLeft = 0, dragMoved = false;
const cardsEl = $('cards');
cardsEl.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch') return; // native touch swipe + scroll-snap
  dragStart = e.clientX; dragLeft = cardsEl.scrollLeft; dragMoved = false;
  cardsEl.classList.add('dragging');
});
window.addEventListener('pointermove', (e) => {
  if (!cardsEl.classList.contains('dragging')) return;
  const dx = e.clientX - dragStart;
  if (Math.abs(dx) > 6) dragMoved = true;
  cardsEl.scrollLeft = dragLeft - dx;
});
window.addEventListener('pointerup', () => {
  if (!cardsEl.classList.contains('dragging')) return;
  cardsEl.classList.remove('dragging');
  setTimeout(() => { dragMoved = false; }, 60);
});
$('cardsPrev').onclick = () => cardsEl.scrollBy({ left: -460, behavior: 'smooth' });
$('cardsNext').onclick = () => cardsEl.scrollBy({ left: 460, behavior: 'smooth' });

// ---------- Wiring ----------
$('loginForm').addEventListener('submit', login);
$('logoutBtn').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.reload(); });
$('refreshBtn').addEventListener('click', loadDashboard);
['modeSelect', 'yearSelect', 'monthSelect', 'weekSelect'].forEach((id) =>
  $(id).addEventListener('change', () => { syncControls(); loadDashboard(); })
);
