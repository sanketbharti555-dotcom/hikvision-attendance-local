/**
 * Roster check: reads ONLY EmployeeID + Status from the master Employees tab (public gviz CSV).
 * No D1 writes. Cached in memory for 10 minutes. Fails closed when no cache and sheet unreachable.
 */
const ROSTER_SHEET_ID = '1AxdiOpaij8Lnx0TV5iMhgVlADfN0LeXzwOdmbzmrlGA';
const ROSTER_TTL_MS = 10 * 60 * 1000;
let rosterCache = { at: 0, active: null };

function parseCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

export async function activeRoster() {
  if (rosterCache.active && Date.now() - rosterCache.at < ROSTER_TTL_MS) return rosterCache.active;
  const tq = encodeURIComponent('SELECT A,L');
  const res = await fetch(`https://docs.google.com/spreadsheets/d/${ROSTER_SHEET_ID}/gviz/tq?tqx=out:csv&sheet=Employees&tq=${tq}`);
  if (!res.ok) {
    if (rosterCache.active) return rosterCache.active;
    throw new Error(`Roster fetch failed: HTTP ${res.status}`);
  }
  const lines = (await res.text()).split(/\r?\n/).filter(Boolean);
  const active = new Set();
  for (const line of lines.slice(1)) {
    const [id, status] = parseCsvLine(line);
    if (id && id.trim() && (status || '').trim().toLowerCase() === 'active') active.add(id.trim());
  }
  if (active.size === 0) {
    if (rosterCache.active) return rosterCache.active;
    throw new Error('Roster empty');
  }
  rosterCache = { at: Date.now(), active };
  return active;
}

export async function isRosterActive(employeeId) {
  return (await activeRoster()).has(String(employeeId || '').trim());
}
