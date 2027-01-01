const $ = (id) => document.getElementById(id);
const api = async (path, opts = {}) => {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
};
const fmtMin = (m) => `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
const badgeClass = (s) => (s === 'PRESENT' || s === 'OVERTIME' ? 'good' : s === 'REVIEW' ? 'warn' : s === 'ABSENT' ? 'bad' : 'warn');

let currentUser = null;
let selectedDate = null;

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
  const now = new Date();
  $('monthInput').value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  $('yearInput').value = now.getFullYear();
  await loadDashboard();
}

async function loadDashboard() {
  const mode = $('modeSelect').value;
  const qs = mode === 'year' ? `year=${$('yearInput').value}` : `month=${$('monthInput').value}`;
  const { summary, days } = await api(`/api/dashboard?${qs}`);
  renderCards(summary);
  renderChart(summary);
  renderReport(days);
  renderReview(days);
}

function renderCards(s) {
  const cards = [
    ['Present Days', s.presentDays], ['Late Days', s.lateDays], ['Early Days', s.earlyDays],
    ['Overtime Days', s.overtimeDays], ['Approved OT', `${s.approvedOtHours}h`],
    ['Avg Worked', `${s.avgWorkedHours}h/day`], ['Needs Review', s.reviewDays], ['Absent', s.absentDays],
  ];
  $('cards').innerHTML = cards.map(([l, n]) => `<div class="stat"><div class="num">${n}</div><div class="lbl">${l}</div></div>`).join('');
}

function renderChart(s) {
  const bars = [
    ['Late', s.latePercent, '#f87171'], ['Early', s.earlyPercent, '#fbbf24'],
    ['Present', s.presentPercent, '#34d399'], ['Overtime', s.overtimePercent, '#38bdf8'],
  ];
  $('chart').innerHTML = bars.map(([l, v, c]) =>
    `<div class="bar-col"><div class="bar" style="height:${Math.max(4, v)}%;background:${c}"></div><strong>${v}%</strong><span class="muted small">${l}</span></div>`
  ).join('');
}

function renderReport(days) {
  $('reportBody').innerHTML = days.map((d) => `
    <tr>
      <td>${d.date}</td>
      <td><span class="badge ${badgeClass(d.status)}">${d.status}</span></td>
      <td>${d.firstIn || '—'}</td><td>${d.lastOut || '—'}</td>
      <td>${fmtMin(d.workedMinutes)}</td>
      <td>${d.lateMinutes ? `${d.lateMinutes}m` : '—'}</td>
      <td>${d.earlyMinutes ? `${d.earlyMinutes}m` : '—'}</td>
      <td>${d.otMinutes ? `${fmtMin(d.otMinutes)}` : '—'}</td>
      <td><button type="button" data-date="${d.date}">View</button></td>
    </tr>`).join('') || '<tr><td colspan="9" class="muted">No records in this period.</td></tr>';
  $('reportBody').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showDay(b.dataset.date)));
}

function renderReview(days) {
  const pending = days.filter((d) => d.needsReview);
  $('reviewList').innerHTML = pending.length
    ? pending.map((d) => `<div class="review-item"><span><strong>${d.date}</strong> <span class="muted">${d.flags.join(', ')}</span></span><button type="button" data-date="${d.date}">Review</button></div>`).join('')
    : '<p class="muted">No pending items 🎉</p>';
  $('reviewList').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showDay(b.dataset.date)));
}

async function showDay(date) {
  selectedDate = date;
  const { day, punches } = await api(`/api/day?date=${date}`);
  $('dayDetail').hidden = false;
  $('detailDate').textContent = date;
  $('timeline').innerHTML = punches.map((p, i) => `<div class="punch">#${i + 1} · ${p.date_time.slice(11, 19)} · event ${p.event_type}</div>`).join('');
  const box = $('suggestionBox');
  if (day.suggestion) {
    box.hidden = false;
    $('suggestionText').textContent = day.suggestion.description || 'Confirm this day.';
    const pairs = day.suggestion.suggestedPairs || [];
    $('suggestedPairs').innerHTML = pairs.map((pr, i) => `
      <div class="pair-row"><span>Pair ${i + 1}</span>
        <input data-i="${i}" data-k="in" value="${String(pr.in).slice(11, 16)}" aria-label="In time" />
        <span>→</span>
        <input data-i="${i}" data-k="out" value="${String(pr.out).slice(11, 16)}" aria-label="Out time" />
      </div>`).join('');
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
  } else {
    box.hidden = true;
  }
  $('otRequestBtn').hidden = !(day.otEligible && day.otMinutes > 0);
  $('otRequestBtn').onclick = async () => {
    await api('/api/overtime/request', { method: 'POST', body: JSON.stringify({ date }) });
    alert('OT approval requested.');
  };
  $('dayDetail').scrollIntoView({ behavior: 'smooth' });
}

$('loginForm').addEventListener('submit', login);
$('logoutBtn').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.reload(); });
$('refreshBtn').addEventListener('click', loadDashboard);
$('modeSelect').addEventListener('change', () => {
  $('monthInput').hidden = $('modeSelect').value !== 'month';
  $('yearInput').hidden = $('modeSelect').value !== 'year';
  loadDashboard();
});
$('monthInput').addEventListener('change', loadDashboard);
$('yearInput').addEventListener('change', loadDashboard);
