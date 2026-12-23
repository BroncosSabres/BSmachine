// rankings-shared.js
// Sport-agnostic rendering helpers shared by the NRL and NFL rankings pages.

// Colour a probability cell from red -> yellow -> green
export function probColor(val) {
  const p = parseFloat(val);
  if (isNaN(p)) return '';
  if (p >= 0.8)  return 'color:#4ade80';  // green
  if (p >= 0.5)  return 'color:#a3e635';  // lime
  if (p >= 0.2)  return 'color:#facc15';  // yellow
  if (p > 0)     return 'color:#fb923c';  // orange
  return 'color:#6b7280';                 // gray (0%)
}

// Spoon/inverse metrics: high prob is bad
export function spoonColor(val) {
  const p = parseFloat(val);
  if (isNaN(p)) return '';
  if (p >= 0.2)  return 'color:#f87171';  // red
  if (p > 0)     return 'color:#fb923c';  // orange
  return 'color:#6b7280';
}

// Form badge: coloured arrow + value
export function formBadge(form) {
  const f = parseFloat(form ?? 0);
  const sign  = f > 0 ? '▲' : f < 0 ? '▼' : '—';
  const color = f > 0 ? '#4ade80' : f < 0 ? '#f87171' : '#6b7280';
  return `<span style="color:${color};font-weight:600">${sign} ${Math.abs(f).toFixed(2)}</span>`;
}

// Rank change badge: positive delta = moved up (smaller rank number)
export function rankChangeBadge(current, prev) {
  if (prev == null) return '';
  const delta = prev - current;
  if (delta > 0) return `<span style="color:#4ade80;font-size:0.7rem;font-weight:600;margin-left:3px">▲${delta}</span>`;
  if (delta < 0) return `<span style="color:#f87171;font-size:0.7rem;font-weight:600;margin-left:3px">▼${Math.abs(delta)}</span>`;
  return `<span style="color:#6b7280;font-size:0.7rem;margin-left:3px">—</span>`;
}

// Colored inline delta badge, e.g. "+3.2%" (green) or "-1.1%" (red).
// invert=true flips which sign counts as "good" - use for metrics where a
// lower number is better (avg_division_rank, avg_conf_seed, avg_league_rank).
export function deltaBadge(delta, { invert = false, suffix = '%', digits = 1, threshold = 0.05 } = {}) {
  if (delta == null || Math.abs(delta) < threshold) return '';
  const sign = delta > 0 ? '+' : '';
  const good = invert ? delta < 0 : delta > 0;
  const color = good ? '#4ade80' : '#f87171';
  return `<span style="color:${color};font-size:0.75rem;margin-left:4px;font-weight:600">${sign}${delta.toFixed(digits)}${suffix}</span>`;
}

// --- Clinch / elimination markers ---------------------------------------------
// clinch_flags (from the model, via the API) is sim-exact: two bits per
// status, 1 << b = every simulation reached it, 1 << (b + 1) = none did;
// b = 0 playoffs, 2 division title, 4 conference #1 seed (NFL: the bye),
// 6 #1 overall draft pick (NFL). With picks on the impact simulators the
// backend combines the matching combos with bit_and, so a marker there means
// "clinched whatever happens in the rest of the picked scenario".
const CLINCH_MARKS = {
  nfl: [
    ['*', f => f & 16, 'Clinched the #1 seed (first-round bye)'],
    ['z', f => f & 4, 'Clinched the division'],
    ['y', f => (f & 1) && (f & 8), 'Clinched a wild card'],
    ['x', f => f & 1, 'Clinched a playoff berth'],
    ['e', f => f & 2, 'Eliminated from playoff contention'],
  ],
  nhl: [
    ['z', f => f & 16, 'Clinched the conference (#1 seed)'],
    ['y', f => f & 4, 'Clinched the division'],
    ['x', f => f & 1, 'Clinched a playoff berth'],
    ['e', f => f & 2, 'Eliminated from playoff contention'],
  ],
};

const SIM_NOTE = ' (in every simulation)';

// Inline marker(s) to put after a team name; '' when nothing is decided or
// the flags are unknown (data written before clinch flags existed).
export function clinchMarker(flags, sport) {
  if (flags == null) return '';
  const mark = CLINCH_MARKS[sport].find(([, test]) => test(flags));
  let html = '';
  if (mark) {
    const [label, , title] = mark;
    const cls = label === 'e' ? 'text-gray-400 bg-gray-700' : 'text-green-300 bg-green-700/40';
    html += `<span class="ml-1 px-1 rounded text-[0.65rem] font-bold font-mono ${cls}" title="${title}${SIM_NOTE}">${label}</span>`;
  }
  if (sport === 'nfl' && (flags & 64)) {
    html += `<span class="ml-1 px-1 rounded text-[0.65rem] font-semibold text-amber-300 bg-amber-700/30" title="Clinched the #1 overall draft pick${SIM_NOTE}">#1 pick</span>`;
  }
  return html;
}

// One-line key for the markers, e.g. under a standings table.
export function clinchLegend(sport) {
  const items = CLINCH_MARKS[sport].map(([label, , title]) => `<b class="font-mono">${label}</b> ${title.toLowerCase()}`);
  if (sport === 'nfl') items.push('<b>#1 pick</b> clinched the #1 overall draft pick');
  return `<p class="text-xs text-gray-500 mt-3">${items.join(' &middot; ')} &mdash; based on every one of the season simulations.</p>`;
}
