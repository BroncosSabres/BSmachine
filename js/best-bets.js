// best-bets.js — drives pages/best_bets.html.
//
// Model prices vs Betfair Exchange back prices, pre-computed off-site (the
// betfair-api repo) and served by /api/best_bets — this page never talks to
// Betfair. Access is per account: the API answers 401 (not signed in), 403
// (signed in, not granted) or the data, and the page shows a sign-in card, a
// "Restricted" card or the tables accordingly. The Filters modal sets which
// markets show, the edge each needs and whether bets are judged at the best
// single bookie's price (the default) or the median across them; it is saved to
// the account. The track-record sidebar aggregates the settled selections
// from /api/best_bets/analysis in the browser, one bet per market as the
// analysis page counts them, so those filters, the sport and the odds range
// apply to the ROI numbers too (its ⚡ line: the outlier bets the Filters' per-market
// outlier rules add, from the same settled selections). NFL / NHL
// scorers open the player's stats window (player-stats-modal.js) and show his
// team and how often he has scored (last 10 / this season / last season / career, from the
// Multi Builder's game_player_logs) against the chance the bookie odds imply.
// The game links to that game's Multi Builder. The Stake column comes from
// the settled selections in /api/best_bets/analysis like each bet (its market,
// edge up to its own, odds near its own: safe-stake.js), at the Risk level
// chosen and the bank entered. Each bet shows its opening, best and current
// odds. The Live view (/api/best_bets/live) is every tracked bet whose game
// has started, until it settles: the score, where the bet stands, its chance
// from here and the expected return, with a projected ROI over them all. Live
// bets are judged by default at their average price while they showed value
// (at the price basis chosen: the best bookie's by default), and pass the
// same filters as the upcoming ones. The Recent view (/api/best_bets/recent)
// is the same bets once settled, from games today / yesterday / in the last
// 3 days / week / 30 days: what each returned, and the ROI against what the model
// expected at kickoff. The Multi Generator view (best-bets-multi.js) builds
// insurance multis at one bookie from every selection priced
// (/api/best_bets/pool). The Filters modal's "Most profitable"
// sets each market from the settled bets (best-bets-optimise.js).
import { BACKEND, apiUrl } from './api-config.js';
import { supabase, getSession } from './supabase-client.js';
import { involvesMyTeam, hasAnyTeams, loadMyTeams, MY_TEAMS_CHANGED } from './my-teams.js';
import { openPlayerStats, STATS_SPORTS } from './player-stats-modal.js';
import { SPORT_LABELS, esc, odds, pct, signedPct, signCls, wonCount,
         selectionText, bestBookHtml, bookPricesHtml, bookLabel, STAR, edgeAtPrice, usesBook, usedPrice, usedWarning, usedWarnHtml, edgeBands, loadStakePrefs, saveStakePrefs, money,
         PROP_KINDS, isProp, outlierHtml, pickOutlierHtml, sportTag, kickoffText } from './best-bets-shared.js';
import { installTapTips } from './tap-tips.js';
import { openBooks, KNOWN_BOOKS } from './best-bets-books.js';
import { decodeRows, stakeModel, stakeFor, liveBet, kellyStake, tierLows, RISK_LEVELS, outlierBets,
         marketKey, propKey, settledBets, hydrateModel } from './safe-stake.js';
import { MODEL_VERSION } from './bb-model-version.js';
import { onePerMarket, onePerMarketAfter, RULE_MIN_BETS, RULE_MIN_GAMES, profit as betProfit } from './roi-stats.js';
import { marketOf, passesMarket, passesBet, priceAt, oddsRangeOf, oddsTyped, oddsText, prefsSummary, spanRange,
         edgeRangeOf, inRange, BASES, LIVE_STAGES, LIVE_STAGE_LABELS, SORTS, LIVE_SORTS, LIVE_FINALS,
         closeAt, lineMoved, hasRealClose, outlierPasses, outRuleOf, outCutsFor, outlierFits, windowKeys, windowTake,
         edgeClass, marketTitle, edgeText, typedRange, judgeLabel, lineSideKey } from './best-bets-filters.js';
import { listedInfo, pointPasses, hasHistory, spanText, lineSeriesOf, linePointsFor, bestBooksOf,
         HIST_UNLISTED, HIST_OUTLIER, hasMovedPrices, heldNow, listedSince, impliedProb, rejudgeAt, takenAt, edgeAtPoint } from './best-bets-history.js';
import { localPrefs, syncPrefs, savePrefs as storePrefs, openFilters, filterKeys, filtersDataReady, autoOptimise } from './best-bets-prefs.js';
import { optimiseMarkets, judgeEdgeOf, rulesOverTime, OPT_MIN_BETS, optStage } from './best-bets-optimise.js';
import { logit, sigmoid, edgeAt as edgeAtOdds } from './calibrate.js';
import { loadCalibration, cachedCalibration, calibrateBet, calEdgeAtPoint, closeBet, closeEdgeAtPoint,
         commissionOf } from './calibrate-client.js';
// The Multi Generator (best-bets-multi.js and the engines it imports, a third
// of the page's code) is loaded once the page is up, or when its view is
// opened first (loadMulti)

const TABS = [
  { key: 'all',     label: 'All',          kinds: ['match_odds', 'handicap', 'anytime_scorer', 'multi_scorer', 'total', ...PROP_KINDS] },
  { key: 'match',   label: 'Match Lines',  kinds: ['match_odds', 'handicap'] },
  { key: 'scorers', label: 'Scorers',      kinds: ['anytime_scorer', 'multi_scorer'] },
  { key: 'props',   label: 'Player Props', kinds: PROP_KINDS },
  { key: 'totals',  label: 'Totals',       kinds: ['total'] },
];
// Track-record bands (edge when first flagged) are widened until each holds
// this many settled bets: see edgeBands in best-bets-shared.js.
const MIN_BAND_BETS = 10;

const $ = id => document.getElementById(id);

let bets = [];             // /api/best_bets rows
let dropped = [];          // /api/best_bets dropped: tracked bets listed at an earlier check, not now
let checkedAt = null;      // when the odds were last fetched (/api/best_bets checked_at)
let calib = null;          // calibrate-client.js: the model-vs-market fit per market (null until in, false if it couldn't be)
let shown = [];            // the rows in the table, in order (data-row indexes it)
let droppedShown = [];     // the No longer value rows, in order (data-row indexes it)
let results = null;        // /api/best_bets/results, loaded on first open
let tab = 'all';
let sport = 'all';
let day = 'all';           // a local kickoff date 'YYYY-MM-DD' (upcoming view only)
let settled = null;        // settled selections as bets, for the stakes (null until loaded)
let stakesFailed = false;
let model = null;          // stakeModel over them at the current settings
let view = 'upcoming';     // 'upcoming' | 'multi' | 'live' | 'recent'
const stakePrefs = loadStakePrefs();

// The filter settings (best-bets-filters.js): which markets, the edge each
// needs, the odds range, the price bets are judged at (the best bookie's or
// the average), sort, My Teams and the Live odds. Kept in this browser and the
// account's profile (best-bets-prefs.js), so they follow the account.
let prefs = localPrefs();
const bookBasis = () => prefs.basis === 'book';

function applyPrefs() {
  $('sort-by').value = prefs.sort;
  $('my-teams-only').checked = prefs.myTeams;
  $('odds-basis').value = prefs.liveStage;
  $('live-sort').value = prefs.liveSort;
  $('live-final').value = prefs.liveFinal;
  $('odds-min').value = prefs.odds[0];
  $('odds-max').value = prefs.odds[1];
}
// The bar's controls into the settings, then saved
function savePrefs() {
  prefs = { ...prefs, sort: SORTS.includes($('sort-by').value) ? $('sort-by').value : 'best', myTeams: $('my-teams-only').checked,
            liveStage: LIVE_STAGES.includes($('odds-basis').value) ? $('odds-basis').value : 'avg',
            liveSort: LIVE_SORTS.includes($('live-sort').value) ? $('live-sort').value : 'best',
            liveFinal: LIVE_FINALS.includes($('live-final').value) ? $('live-final').value : 'any',
            odds: [$('odds-min').value.trim(), $('odds-max').value.trim()] };
  storePrefs(prefs);
}

// Sport / My Teams: shared by the table and the track record.
function passes(r) {
  return (sport === 'all' || r.sport === sport)
    && (!$('my-teams-only').checked || !hasAnyTeams() || involvesMyTeam(r.sport, r.home_team, r.away_team));
}
// Its market switched on, the edge that market needs and the odds range, both
// at the median: the same bets pass whichever price they are taken at. An
// outlier price needs no edge (unless Filters has outliers off) and is judged
// by the market's own outlier rule in Filters (best-bets-filters.js
// outlierPasses / windowKeys): upcoming, at its gap and edge class now, the
// backend's verdict standing for "Where they've paid"; live, by its window -
// where it showed before kickoff - against the fitted thresholds (fits, from
// the settled selections' load) or the gaps chosen, else outlier_on.
let fits = null;   // best-bets-filters.js outlierFits of /api/best_bets/analysis outliers
const outClassOf = r => r.outlier?.edge_class ?? edgeClass(r.edge, r.best_book_edge);
function outKeys(r) {
  const fp = fprefs(), key = marketOf(r);
  return !r.out_window || (!fits && outRuleOf(fp, key).mode === 'paid') ? null : windowKeys(fp, key, r.out_window, fits);
}
function isOutlierBet(r) {
  const fp = fprefs(), key = marketOf(r);
  if (r.outlier) return outlierPasses(fp, key, { gap: r.outlier.disc, cls: outClassOf(r), paid: r.outlier.is_outlier });
  const keys = outKeys(r);
  if (keys) return keys.length > 0;
  return outlierPasses(fp, key, { gap: null, cls: null, paid: !!(r.outlier_on ?? r.outlier_at) });
}
// How the viewer's Filters judge a bet's outlier price, for its chip
// (best-bets-shared.js outlierChipHtml's view)
function outView(r, cls, cons, paidCut) {
  const fp = fprefs(), key = marketOf(r);
  const mode = fp.outliers === 'off' ? 'all-off' : outRuleOf(fp, key).mode;
  const cut = mode === 'paid' && paidCut !== undefined ? paidCut : outCutsFor(fp, key, fits, cons)[cls] ?? null;
  return { lit: isOutlierBet(r), mode, cut, byClass: !!fits?.byClass || !!r.outlier?.classes };
}
const rowOutView = r => outView(r, outClassOf(r), r.outlier.cons, r.outlier.threshold);
// A live pick's: from the window keys it showed under, else its first 10%+ gap
function pickView(r) {
  const keys = outKeys(r);
  const t = keys?.length ? windowTake(r.out_window, keys) : null;
  const v = outView(r, t?.cls ?? null, t?.cons ?? null);
  return t ? { ...v, cls: t.cls, disc: t.cons ? t.first / t.cons - 1 : null, best: t.first, cons: t.cons, book: t.book } : v;
}
// Filters can judge by the calibrated edge (r.cal, calibrate-client.js) or the
// predicted-close edge (r.close, close-model.js): once the calibration (and
// its close model) is in. Until then, by the model's edge and its ranges. Both
// are at the price the bet is taken at (the best bookie's, with Price on best
// bookie), not the median.
const fprefs = () => ((prefs.judge === 'cal' && !calib) || (prefs.judge === 'close' && !calib?.close)
  ? { ...prefs, judge: 'model' } : prefs);
const judgeBy = () => fprefs().judge;
const judging = () => judgeBy() === 'cal';
const judgedEdge = r => (judgeBy() === 'cal' ? (r.cal ? r.cal.bookEdge : null)
  : judgeBy() === 'close' ? (r.close ? r.close.edge : null)
  : judgeBy() === 'book' ? (r.bestEdge ?? r.best_book_edge ?? r.edge) : (r.avgEdge ?? r.edge));
const passesFilters = r => passesBet(fprefs(), marketOf(r), judgedEdge(r), r.avgBack ?? r.median ?? r.back, isOutlierBet(r));
// A price-history point judged as the filters judge (best-bets-history.js)
const pointEdge = r => (judgeBy() === 'cal' ? (pt => calEdgeAtPoint(calib, r, pt, bookBasis()))
  : judgeBy() === 'close' ? (pt => closeEdgeAtPoint(calib, r, pt, bookBasis()))
  : judgeBy() === 'book' ? (pt => edgeAtPoint(pt, commissionOf(r))) : null);
const listedPass = r => pt => pointPasses(fprefs(), marketOf(r), pt, pointEdge(r));
// Held listings count (best-bets-history.js heldWalk): a bet stays listed
// while its price taken is at or above the lowest it was listed at
const listingOf = (r, end) => listedInfo(r.history, listedPass(r), end, commissionOf(r));

// --- held listing ---------------------------------------------------------------
// A bet the list showed stays on it while it can still be had at a price it
// was listed at (best-bets-history.js heldNow): a price that has risen past
// the edge band or the odds range, or an outlier gap the other bookies have
// closed, keeps it. It drops off (to No longer value) when the best price
// falls below the lowest price it was listed at, or a model update means
// that price doesn't pass any more.

// A row's latest check as a history point. r: a /api/best_bets row or
// dropped bet, as it comes (back: the median) or at the price chosen
// (upcomingAt: median set)
const nowPoint = r => [Math.floor(nowOrGone(r)), r.median ?? r.back, r.best_book_back ?? null, r.edge,
                       r.outlier?.is_outlier ? HIST_OUTLIER : 0, r.best_book ?? null, r.cons_back ?? null];
// The price its listing is held at: the best bookie's, else the median
const takenNow = r => r.best_book_back ?? r.median ?? r.back;

// heldNow for a row of the bets or the dropped list, judged under the current
// filters, its latest check passing or not as `passesNow` says; null where it
// has no history to tell by. Kept per row until the settings or the
// calibration change.
let heldCache = new WeakMap(), heldStamp = [];
function holdOf(raw, passesNow) {
  if (heldStamp[0] !== prefs || heldStamp[1] !== calib) { heldCache = new WeakMap(); heldStamp = [prefs, calib]; }
  const c = heldCache.get(raw);
  if (c && c.passesNow === passesNow) return c.h;
  let h = null;
  if (hasHistory(raw.history)) {
    const np = nowPoint(raw), pass = listedPass(raw);
    h = heldNow(raw.history, np, p => (p === np ? passesNow : pass(p)), commissionOf(raw));
  }
  heldCache.set(raw, { passesNow, h });
  return h;
}

// When a bet on the list was listed (unix s): the start of the listing it is
// in now under the current filters, held checks counting, from its history
// (best-bets-history.js listedSince; its latest check is listed, it being on
// the list). Without a history, when this browser first saw it listed; else null.
function listingSince(r) {
  if (hasHistory(r.history)) {
    const np = nowPoint(r), pass = listedPass(r);
    const t = listedSince([...r.history, np], p => p === np || pass(p), commissionOf(r));
    if (t != null) return t;
  }
  const s = seen[rowKey(r)];
  return s?.[0] ? s[0] / 1000 : null;
}

// The model's edge at a price for an upcoming bet (its median: r.median, else
// back), as the stakes judging by the best price read it
const stakeEdgeAt = (r, price) => edgeAtPrice(price, { median: r.median ?? r.back, edge: r.edge, best: r.best_book_back,
                                                       bestEdge: r.best_book_edge, prob: r.model_prob });

// The model's edge at the point a held bet is held at, as the model prices
// it now: at its median (what the model judge bands), or judging by the best
// price, at the price it was taken at there
function heldEdgeNow(r) {
  const f = r.held?.floorPoint;
  if (!f) return null;
  const com = commissionOf(r), prob = impliedProb(nowPoint(r), com);
  return judgeBy() === 'book' ? edgeAtPoint(f, com, takenAt(f), prob) : rejudgeAt(f, prob, com)[3];
}

// The bookies that had the best price while the list showed a bet under the
// filters, up to `end` (unix s), each at the highest price it was best at
// (best-bets-history.js bestBooksOf): { books, when }. A bet it never showed
// (Live's Show them): while its median edge was positive. Empty where the
// history names no bookie (Betfair; an older backend). The Live tab's.
function bestBooks(r, end) {
  const books = bestBooksOf(r.history, listedPass(r), end);
  return books.length ? { books, when: 'while the list showed it under your filters' }
    : { books: bestBooksOf(r.history, p => p[3] > 0 && !(p[4] & HIST_UNLISTED), end), when: 'while its median edge was positive' };
}

// "Best at Sportsbet 3.40 · TAB 3.30", the highest price first
function booksHtml(label, { books, when }, lead) {
  if (!books.length) return '';
  const title = `${lead} ${when}, each at the highest price it was best at:\n`
    + books.map(b => `${b.book}: ${odds(b.price)}${b.secs == null ? '' : `, the best for ${spanText(b.secs)} in all`}`).join('\n');
  return `<div class="text-[11px] text-gray-400 leading-snug" title="${esc(title)}">${label} ${books.map(b => `<span class="whitespace-nowrap">`
    + `<span class="font-semibold text-gray-200">${esc(bookLabel(b.book))}</span> <span class="tabular-nums text-amber-400/90">${odds(b.price)}</span></span>`).join(' · ')}</div>`;
}

const bookNames = r => new Set(r.best_book ? r.best_book.split(', ') : []);
const nowOrGone = r => Math.min(Date.now() / 1000, r.gone_at ? Date.parse(r.gone_at) / 1000 : Infinity);

const byTime = (a, b) => new Date(a.kickoff) - new Date(b.kickoff);
// A game's bets sort together under it
const gameKey = r => `${r.sport}:${r.game_id}`;
// Descending, nothing to go on last
const desc = (x, y) => (y ?? -Infinity) - (x ?? -Infinity);
const SORT_LABELS = { best: 'best edge', edge: 'average edge', time: 'start time', listed: 'newest listed' };

// The kickoff's date in the viewer's time zone, 'YYYY-MM-DD'
function dayOf(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const passesDay = r => day === 'all' || dayOf(r.kickoff) === day;

// --- access states ----------------------------------------------------------

function gateCard(title, text, button) {
  $('content').classList.add('hidden');
  $('gate').innerHTML = `
    <div class="card text-center py-10">
      <div style="font-family:'Barlow Condensed',system-ui,sans-serif; font-size:1.25rem; font-weight:700; margin-bottom:0.5rem;">${title}</div>
      <div style="color:#8892a4; font-size:0.875rem; line-height:1.6;${button ? ' margin-bottom:1.25rem;' : ''}">${text}</div>
      ${button || ''}
    </div>`;
}

function showSignIn() {
  const next = encodeURIComponent(location.pathname + location.search);
  gateCard('Sign in required', 'Best Bets is only available to signed-in accounts with access.',
    `<a href="/pages/login.html?next=${next}"
        style="display:inline-block; padding:0.65rem 1.5rem; border-radius:8px; font-family:'Barlow Condensed',system-ui,sans-serif; font-size:1rem; font-weight:700; letter-spacing:0.05em; text-transform:uppercase; background:#f59e0b; color:#0a0d14; text-decoration:none;">Sign In</a>`);
}

const showRestricted = () => gateCard('Restricted', "This page is restricted. Your account doesn't have access to Best Bets.");

// The session is read on every call, never kept: access tokens last an hour
// and the Live poll outlives that. getSession hands back a refreshed one once
// it has expired. A 401 refreshes and retries once before the sign-in card,
// since the backend also answers 401 when Supabase's token check blips.
async function api(path, known = null) {
  const call = session => fetch(`${BACKEND}/${path}`, { headers: { Authorization: `Bearer ${session.access_token}` } });
  let session = known || await getSession();   // known: just read, so the request goes out at once
  if (!session) { showSignIn(); return null; }
  let res = await call(session);
  if (res.status === 401) {
    const { data } = await supabase.auth.refreshSession();
    session = data?.session;
    if (session) res = await call(session);
  }
  if (res.status === 401 || !session) { showSignIn(); return null; }
  if (res.status === 403) { showRestricted(); return null; }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// A request sent ahead, before the list is in (the backend builds each in
// its own time, so the page needn't wait for one to ask for the next): ->
// its data, or null for anything but a 200. Nothing else: its loader takes
// it, or asks again through api(), which handles signing in and access.
function prefetch(path, session) {
  return fetch(`${BACKEND}/${path}`, { headers: { Authorization: `Bearer ${session.access_token}` } })
    .then(res => (res.ok ? res.json() : null)).catch(() => null);
}
// The prefetched data, else api(path) as usual
const fetched = async (pre, path) => (pre && await pre) || api(path);

// --- shared rendering -------------------------------------------------------

// The game's Multi Builder. NFL needs the week as well as the game.
function builderUrl(r) {
  const page = 'pages/tryscorer_predictions.html';
  if (r.sport === 'nfl') return `/nfl/${page}?${r.week != null ? `week=${r.week}&` : ''}game_id=${r.game_id}`;
  if (r.sport === 'nhl') return `/nhl/${page}?game_id=${r.game_id}`;
  return `/nrl/${page}?match_id=${r.game_id}${r.sport === 'nrlw' ? '&comp=nrlw' : ''}`;
}

// Wide screens: a column of its own. Phones: a line under the selection
// (gameLine), to leave the width for the prices.
function gameCell(r) {
  return `<td class="hidden sm:table-cell px-2 py-2">
    <a href="${builderUrl(r)}" title="Open this game in the Multi Builder"
       class="block font-semibold text-gray-100 hover:underline decoration-gray-500 underline-offset-2">${esc(r.home_team)} <span class="text-gray-500 font-normal">v</span> ${esc(r.away_team)}</a>
    <div class="text-[11px] text-gray-500">${sportTag(r.sport)} · ${esc(kickoffText(r.kickoff))}</div>
  </td>`;
}

function gameLine(r, when) {
  return `<div class="sm:hidden text-[11px] text-gray-500 leading-snug">${sportTag(r.sport)} ·
    <a href="${builderUrl(r)}" class="text-gray-400 hover:underline">${esc(r.home_team)} v ${esc(r.away_team)}</a> · ${when}</div>`;
}

// --- price history ------------------------------------------------------------
// /api/best_bets rows carry history: [unix s, median, best bookie's price] at
// every check so far, runs of one price cut to their ends.

// [unix s, price] at the price on show (the best bookie's, else the median)
const seriesOf = r => (r.history || []).map(([t, med, book]) => [t, r.atBook ? (book ?? med) : med]);

// The latest move: the price now against the last different one, and when it moved
function lastMove(series) {
  const now = series.at(-1)?.[1];
  for (let i = series.length - 2; i >= 0; i--) {
    if (series[i][1] !== now) return { from: series[i][1], to: now, at: series[i + 1][0], up: now > series[i][1] };
  }
  return null;
}

function agoText(unix) {
  const mins = Math.max(0, Math.round((Date.now() / 1000 - unix) / 60));
  return mins < 60 ? `${mins} min ago` : mins < 2880 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} days ago`;
}

// Lengthened (a better price than before) up and green, shortened down and red
function moveArrow(mv) {
  if (!mv) return '';
  return mv.up ? '<span class="text-green-400 text-[10px] ml-0.5" aria-label="lengthened">▲</span>'
    : '<span class="text-red-400 text-[10px] ml-0.5" aria-label="shortened">▼</span>';
}

// A value over time as a step line (it holds until the next check), with the
// latest marked: the price, or a main line's line (lineSeriesOf). mark: a
// dashed guide at that value (the bet's own line); tone: the latest's colour,
// 'for' / 'against' the bet (default amber, the price now).
const SPARK_TONES = { for: '#4ade80', against: '#f87171' };
function sparkline(series, { mark = null, tone = null } = {}) {
  if (series.length < 2) return '';
  const W = 64, H = 16, P = 2;
  const t0 = series[0][0], t1 = series.at(-1)[0];
  const vals = series.map(p => p[1]);
  const lo = Math.min(...vals, mark ?? Infinity), hi = Math.max(...vals, mark ?? -Infinity);
  const x = t => (t1 === t0 ? W - P : P + (t - t0) / (t1 - t0) * (W - 2 * P)).toFixed(1);
  const y = v => (hi === lo ? H / 2 : H - P - (v - lo) / (hi - lo) * (H - 2 * P)).toFixed(1);
  let d = `M${x(t0)},${y(vals[0])}`;
  for (let i = 1; i < series.length; i++) d += `H${x(series[i][0])}V${y(vals[i])}`;
  const guide = mark == null ? '' : `<line x1="${P}" x2="${W - P}" y1="${y(mark)}" y2="${y(mark)}" stroke="currentColor" stroke-width="0.75" stroke-dasharray="2 2" opacity="0.6"/>`;
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="inline-block text-gray-500" aria-hidden="true">
    ${guide}<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/>
    <circle cx="${x(t1)}" cy="${y(vals.at(-1))}" r="2" fill="${SPARK_TONES[tone] || '#fbbf24'}"/></svg>`;
}

// --- line moves ----------------------------------------------------------------
// Main lines (spreads, totals, NFL yards) move the line, not the price: their
// price history is one line's and sits near 1.90, so where the line went
// (line_history) is what shows how the market moved.

// A line as the market quotes it: a handicap signed, a total or yards plain
const lineText = (r, x) => (r.market_kind === 'handicap' && x > 0 ? `+${x}` : `${x}`);
// "+1 pt", "−2.5 yds": how far a line moved a bet's way
function ptsText(r, pts) {
  const a = Math.abs(pts), unit = isProp(r) ? 'yd' : 'pt';
  return `${pts > 0 ? '+' : pts < 0 ? '−' : ''}${a} ${unit}${a === 1 ? '' : 's'}`;
}

// A row's line history for the sparkline: { series, from, now, pts (how far
// from the row's own line the market is now, its way) }, or null when its
// line hasn't moved
function lineInfo(r) {
  const series = lineSeriesOf(r);
  if (!series) return null;
  const now = series.at(-1)[1];
  return { series, from: series[0][1], now, pts: linePointsFor(r.side, r.line, now) };
}

// The sparkline: the price, through any line moves where the bet's earlier
// lines' prices are in its history converted to its line (hasMovedPrices);
// else the line where it has moved (a guide at the row's own line, the
// latest coloured by whether the market went its way). Up is a better offer
// for this side either way, as a longer price is: an over's line falling, an
// under's or a handicap's (the side's own) rising.
function historySpark(r, series, { tone = true } = {}) {
  const li = lineInfo(r);
  if (!li || hasMovedPrices(r)) return sparkline(series);
  const t = !tone || li.pts === 0 ? null : li.pts > 0 ? 'for' : 'against';
  const sgn = r.side === 'over' ? -1 : 1;
  const offer = li.series.map(([at, x]) => [at, sgn * x]);
  return `<span class="inline-flex items-center gap-1"><span class="text-[10px] text-gray-500">line</span>${sparkline(offer, { mark: sgn * r.line, tone: t })}</span>`;
}

// The tooltip's lines about the line, where it has moved
function lineTitle(r) {
  const li = lineInfo(r);
  if (!li) return [];
  // Gone at its own line: the selection itself was taken down, not moved
  const when = r.gone_at && li.now === r.line ? 'when last priced' : 'now';
  const out = [`Line: ${lineText(r, li.from)} when first priced, ${lineText(r, li.now)} ${when}. `
    + (hasMovedPrices(r)
      ? `Bookies move these lines rather than the price: the prices from while it was at ${[...new Set(r.line_history.map(p => p[1]))].filter(x => x !== r.line).map(x => lineText(r, x)).join(', ')} are converted to ${lineText(r, r.line)} (by the model's chances at each line), so the price history runs through the moves.`
      : "Bookies move these lines rather than the price, so the price above is this line's only.")];
  if (li.now !== r.line) out.push(`This bet is at ${lineText(r, r.line)}: the market has moved ${ptsText(r, li.pts)} its way since.`);
  return out;
}

// now: when the price is from ('now', or 'when last priced' off the board);
// extra: lines before the line-move ones
function historyTitle(r, series, mv, { now = 'now', extra = [] } = {}) {
  const lines = [`${r.atBook ? 'Best bookie price' : 'Median price'}: ${odds(r.back)} ${now}`];
  if (mv) lines.push(`${mv.up ? 'Lengthened' : 'Shortened'} from ${odds(mv.from)} ${agoText(mv.at)}`);
  else if (series.length) lines.push(`Unchanged since ${kickoffText(new Date(series[0][0] * 1000))}`);
  if (series.length > 1) {
    const vals = series.map(p => p[1]);
    lines.push(`Since ${kickoffText(new Date(series[0][0] * 1000))}: low ${odds(Math.min(...vals))}, high ${odds(Math.max(...vals))}`);
  }
  lines.push(`Open ${odds(r.open)}: the first price recorded. Best ${odds(r.best)}: the highest since it first showed value.`);
  return [...lines, ...extra, ...lineTitle(r)].join('\n');
}

// Scorers with a stats window (the multi builders' player_detail endpoints).
const hasStats = r => r.player_id != null && STATS_SPORTS.includes(r.sport);
// Rows that open the details window: a player's (with his stats), or any
// bet with its bookies' prices to list
const canOpen = r => hasStats(r) || !!r.books?.length;

// --- scorer history -----------------------------------------------------------
// One /api/<sport>/game_player_logs per game on show, fetched as its rows
// first appear: {players: {id: {stat: {l10|cur|prev|car: [[value, games], ...]}}},
// sides: {id: 'home'|'away'}, prev_season}.
const LOG_STAT = { nfl: 'td', nhl: 'goal' };
// Over / under player markets: the log stat each is settled on
const PROP_LOG_STAT = { pass_yds: 'pass_yds', pass_tds: 'pass_td', rec_yds: 'rec_yds', rush_yds: 'rush_yds',
                        assists: 'assist', points: 'point' };
const HIT_BAND = 3;        // points either side of the bookie's chance shown neutral
const logs = new Map();    // 'sport:game_id' -> response (undefined = loading, null = failed)
const logsKey = r => `${r.sport}:${r.game_id}`;
let logsPaint = 0;

// A few games at a time: each request holds a database connection on the
// backend, and a slate can be 20 games.
const LOGS_PARALLEL = 3;
const logsQueue = [];
let logsActive = 0;

async function fetchLogs(sport, gameId) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(apiUrl(sport, `game_player_logs/${gameId}`));
      if (res.ok) return await res.json();
    } catch { /* try once more */ }
  }
  return null;
}

function pumpLogs() {
  while (logsActive < LOGS_PARALLEL && logsQueue.length) {
    const { key, sport, gameId } = logsQueue.shift();
    logsActive++;
    fetchLogs(sport, gameId).then(data => {
      logsActive--;
      logs.set(key, data);
      clearTimeout(logsPaint);          // several land together: one repaint
      logsPaint = setTimeout(renderView, 60);
      pumpLogs();
    });
  }
}

function loadLogs(rows) {
  for (const r of rows) {
    const key = logsKey(r);
    if (!hasStats(r) || logs.has(key)) continue;
    logs.set(key, undefined);
    logsQueue.push({ key, sport: r.sport, gameId: r.game_id });
  }
  pumpLogs();
}

// The player's team, once the game's logs are in.
function teamOf(r) {
  const side = logs.get(logsKey(r))?.sides?.[r.player_id];
  return side === 'home' ? r.home_team : side === 'away' ? r.away_team : null;
}

const histGames = h => h.reduce((s, [, n]) => s + n, 0);
const histHit = (h, line) => h.reduce((s, [v, n]) => s + (v >= line ? n : 0), 0) / histGames(h);
// Share of games the selection would have won: N+ for scorers, over / under the line for props
const hitRate = (h, r) => !isProp(r) ? histHit(h, r.line || 1)
  : h.reduce((s, [v, n]) => s + ((r.side === 'under' ? v < r.line : v > r.line) ? n : 0), 0) / histGames(h);

// How often he has hit this selection over his last 10 games, this season,
// last season and his career: green above the chance the bookie odds imply,
// red below.
function historyHtml(r) {
  if (!hasStats(r)) return '';
  const data = logs.get(logsKey(r));
  if (data === undefined) return '<span class="bsm-skeleton h-3 w-40 block mt-1"></span>';
  const hist = data?.players?.[r.player_id]?.[isProp(r) ? PROP_LOG_STAT[r.market_kind] : LOG_STAT[r.sport]];
  if (!hist) return '';
  const implied = Math.round(100 / r.back);
  // NHL seasons span two years ("25-26"), NFL's are named by the start year
  const season = y => r.sport === 'nhl' ? `${String(y).slice(2)}-${String(y + 1).slice(2)}` : String(y);
  const cur = season(data.prev_season + 1), prev = season(data.prev_season);
  const wins = [
    ['l10', g => `L${Math.min(g, 10)}`, 'Last games played (up to 10)'],
    // Older backends don't send cur: leave it out rather than show a blank
    ...(hist.cur ? [['cur', () => cur, `${cur} season so far, playoffs included`]] : []),
    ['prev', () => prev, `${prev} season, playoffs included`],
    ['car', () => 'Career', 'Every game of his career, playoffs included'],
  ];
  return `<div class="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-gray-400 leading-none">${wins.map(([w, label, tip]) => {
    const h = hist[w] || [], g = histGames(h);
    const hit = g ? Math.round(hitRate(h, r) * 100) : null;
    const cls = hit == null || Math.abs(hit - implied) <= HIT_BAND ? 'text-gray-200' : hit > implied ? 'text-green-400' : 'text-red-400';
    const title = `${tip}: ${g} game${g === 1 ? '' : 's'} · bookie odds imply ${implied}%`;
    return `<span class="whitespace-nowrap" title="${esc(title)}">${label(g)} ${g ? `<span class="${cls} font-semibold">${hit}%</span>` : '–'}</span>`;
  }).join('')}</div>`;
}

// fresh: listed since the last time the page looked (a "New" chip)
function selectionCell(r, { fresh = false } = {}) {
  const name = esc(selectionText(r));
  const team = hasStats(r) ? teamOf(r) : null;
  return `<td class="px-2 py-2">
    <div class="font-semibold text-gray-100">${hasStats(r)
      ? `<button type="button" class="text-left font-semibold group-hover:underline decoration-gray-500 decoration-dotted underline-offset-2" title="Show player stats">${name}</button>`
      : name}${team ? ` <span class="ml-1 text-xs font-medium text-gray-400 whitespace-nowrap">${esc(team)}</span>` : ''}${fresh
      ? ' <span class="ml-1 rounded bg-green-500/15 border border-green-500/40 px-1 text-[10px] font-semibold text-green-300 align-middle" title="Listed in the last half hour">New</span>' : ''}</div>
    <div class="text-[11px] text-gray-500">${esc(r.market_name)}</div>
    ${gameLine(r, esc(kickoffText(r.kickoff)))}
    ${r.gone_at ? bestBookHtml(r, r.atBook ? r.median : null) : bookPricesHtml(r, r.atBook ? r.median : null, { favs: prefs.books, use: prefs.use })}
    ${r.gone_at ? '' : usedWarnHtml(r, r.mine)}
    ${r.outlier && outlierHtml(r, rowOutView(r)) ? `<div class="mt-0.5">${outlierHtml(r, rowOutView(r))}</div>` : ''}
    ${historyHtml(r)}
  </td>`;
}

function renderTabs() {
  $('view-tabs').innerHTML = TABS.map(t => `
    <button type="button" data-tab="${t.key}" role="tab" aria-selected="${t.key === tab}"
            class="px-4 py-1.5 rounded-md text-sm transition-all ${t.key === tab
              ? 'bg-amber-400 text-gray-900 font-bold' : 'text-gray-400 font-semibold hover:text-gray-200'}">${t.label}</button>`).join('');
}

// The rows behind the view on show
const viewRows = () => view === 'live' ? (liveData?.rows || []) : view === 'recent' ? (recentData?.rows || []) : bets;

function renderSportPills() {
  const source = viewRows();
  const present = Object.keys(SPORT_LABELS).filter(s => source.some(r => r.sport === s));
  if (sport !== 'all' && !present.includes(sport)) sport = 'all';
  $('sport-pills').innerHTML = (present.length > 1 ? ['all', ...present] : []).map(s => `
    <button type="button" data-sport="${s}"
            class="px-2.5 py-1 rounded-full border text-xs font-semibold transition-colors ${s === sport
              ? 'border-amber-400 text-amber-400' : 'border-gray-700 text-gray-400 hover:text-gray-200'}">${s === 'all' ? 'All' : SPORT_LABELS[s]}</button>`).join('');
}

// Today, Tomorrow, the weekday within the week ahead, else the date
function dayLabel(key) {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const ahead = Math.round((date - today) / 86400000);
  if (ahead === 0) return 'Today';
  if (ahead === 1) return 'Tomorrow';
  if (ahead > 1 && ahead < 7) return date.toLocaleDateString(undefined, { weekday: 'long' });
  return date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

// The days the upcoming bets start on. Upcoming only: live games have
// started, and Recent has its periods.
function renderDayFilter() {
  const days = [...new Set(bets.map(r => dayOf(r.kickoff)).filter(Boolean))].sort();
  if (day !== 'all' && !days.includes(day)) day = 'all';
  $('day-wrap').classList.toggle('hidden', view !== 'upcoming' || days.length < 2);
  $('day-filter').innerHTML = ['all', ...days].map(k =>
    `<option value="${k}"${k === day ? ' selected' : ''}>${k === 'all' ? 'Any' : esc(dayLabel(k))}</option>`).join('');
}

// --- stakes -----------------------------------------------------------------
// Settled selections as the analysis page counts them by default: at the
// average price while they showed value (the 'avg' stage - only selections
// that did), every source, one bet per market; judging by the best price,
// while the edge there showed value ('bavg'), each bet's edge the one at the
// best price (best-bets-optimise.js optStage)
const stakeStage = () => optStage(fprefs());

const VERDICT_TEXT = { thin: 'too few to call', open: 'unproven', ahead: 'proven profit', behind: 'proven loss' };

let settledRows = null;    // decoded /api/best_bets/analysis rows
let settledBasis = null;   // the price basis `settled` was read at
let settledStage = null;   // and the stage (stakeStage)
let modelKey = null;       // what `model` was built from
// The model built ahead on the VM (/api/best_bets/model, tools/build-model.mjs)
// for this data and this code's MODEL_VERSION: the stake model at each
// setting and the calibration, with their bootstraps and fits done. Null:
// the page works them out itself, as it always did.
let vmModel = null;

// The stake model, rebuilt only when what it reads changes (the basis, the
// risk level, the detail): it bootstraps every market's grid, unless the
// VM's (vmModel) has it
function buildModel() {
  const stage = stakeStage();
  if (settledRows && (settledBasis !== prefs.basis || settledStage !== stage)) {
    settled = settledBets(settledRows, stage, prefs.basis);
    settledBasis = prefs.basis;
    settledStage = stage;
  }
  const key = settled && [prefs.basis, stage, stakePrefs.risk, stakePrefs.detail].join('|');
  if (key && key === modelKey) return;
  modelKey = key;
  const built = settled && vmModel?.stakes?.[key];
  model = built ? hydrateModel(built) : settled && stakeModel(settled, stakePrefs.risk, stakePrefs.detail);
}

let settledVersion = null;  // /api/best_bets/analysis version (what the calibration is cached by)

// The next task: the page answers input between loadStakes' steps rather
// than freezing for all of them at once
const nextTask = () => (globalThis.scheduler?.yield ? scheduler.yield() : new Promise(r => setTimeout(r, 0)));

// preModel: the /api/best_bets/model request (its data, or null). The VM's
// model for this code's MODEL_VERSION (the API sends it only while it is the
// current analysis data's) carries the rows of it the page reads (its slim
// rows), so the analysis data itself is fetched only without one.
async function loadStakes(preModel = null) {
  let landed = false;
  try {
    const built = await Promise.resolve(preModel).catch(() => null);
    const usable = !!built && built.model_version === MODEL_VERSION && Array.isArray(built.rows);
    const data = usable ? built : await fetched(null, 'best_bets/analysis');
    if (!data) return;
    await nextTask();
    const rows = decodeRows(data).filter(r => String(r.market_id).startsWith('oddsapi:'));   // no Betfair
    await nextTask();
    // All of the new data's state at once: anything that draws between the
    // steps (a refresh, the account's filters arriving) sees old or new, not both
    settledRows = rows;
    settledVersion = data.version ?? null;
    vmModel = usable || (built && built.model_version === MODEL_VERSION && built.version != null
      && built.version === settledVersion) ? built : null;
    fits = outlierFits(data.outliers);
    settledBasis = modelKey = null;
    keepOptimised();
    buildModel();
    filtersDataReady(fits);
    landed = startCalibration();
  } catch {
    stakesFailed = true;
  }
  await nextTask();
  // With the calibration in already, the whole page (as its own redraw would
  // have, straight after); the track record a task after the list
  if (landed) renderChrome();
  renderView();
  await nextTask();
  renderTrackRecord();
}

let calibBasis = null;   // the price basis calib is for, or is being fitted for

// The calibration (calibrate-client.js): the VM's for this data (vmModel: the
// parts this page reads, the same at every price basis) or this browser's
// cache, applied at once (-> true: the caller redraws), else fitted in a
// Worker, and the page redraws when it lands
function startCalibration() {
  if (!settledRows) return false;
  const basisNow = calibBasis = prefs.basis;
  const hit = vmModel?.calib || cachedCalibration(settledVersion, basisNow);
  if (hit) {
    applyCalibration(hit);
    return true;
  }
  loadCalibration(settledRows, { version: settledVersion, basis: basisNow, prefs }).then(c => {
    if (basisNow !== prefs.basis) return;   // the basis changed meanwhile: its own fit is under way
    applyCalibration(c);
    render();
  });
  return false;
}

function applyCalibration(c) {
  calib = c || false;
  keepOptimised();   // judging by the calibrated edge, it waited for this
  filtersDataReady();
}

// The calibration again when the price basis has changed since it was
// started (the account's filters arriving), whether it has landed or not
function ensureCalibration() {
  if (calibBasis !== null && calibBasis !== prefs.basis) startCalibration();
}

// Kept on "Most profitable" (prefs.autoOpt): the filters re-fitted to the
// settled bets and calibration in now -> whether that changed them
function keepOptimised() {
  const next = autoOptimise(prefs, optimise);
  if (!next) return false;
  prefs = next;
  return true;
}

function stakeTitle(s) {
  const risk = model.risk;
  const binText = t => {
    const st = t.stats;
    return `${t.label}: ${st.n ? `${signedPct(st.roi)} on ${st.n} bet${st.n === 1 ? '' : 's'} over ${st.games} game${st.games === 1 ? '' : 's'}` : 'no settled bets'}`
      + `, ${VERDICT_TEXT[st.verdict]}${st.low != null ? ` (low end ${signedPct(st.low)})` : ''}${st.thin && st.n ? ', on few bets' : ''}`;
  };
  const lines = [
    s.reason === 'outlier' ? `No stake: outlier. ${s.outlier.label}: past here a bigger model edge has meant model error, not value.`
    : s.reason === 'behind' ? 'No stake: bets like this have proven a loss.'
    : s.reason ? 'No stake yet: bets like this have not proven a profit.'
    : `Stake ${pct(s.frac, 2)} of the bank${s.dollars != null ? ` (${money(s.dollars)})` : ''}`,
  ];
  if (s.thin) lines.push(`⚠ Not proven yet: this rests on ${s.used.stats.n} bet${s.used.stats.n === 1 ? '' : 's'} over ${s.used.stats.games} game${s.used.stats.games === 1 ? '' : 's'}. `
    + `A band is called proven at ${RULE_MIN_BETS} bets over ${RULE_MIN_GAMES} games; with fewer, its range runs narrower than it should, so the stake is less sure than it looks.`);
  const band = s.used || s.path[0];
  if (band) {
    lines.push('', "Bets like this (this market's settled bets in its edge band, as the analysis page and Most profitable band them):", `→ ${binText(band)}`);
    if (band.stats.low != null) lines.push(...tierLows(band.stats, risk).map(t =>
      `${t.conf === s.kelly?.conf ? '→' : '·'} ${+(t.conf * 100).toFixed(1)}% sure: low end ${signedPct(t.low)}${t.low > 0 ? `, ${t.k.toFixed(2)} × Kelly` : ''}`));
  }
  if (s.kelly) lines.push('', `${s.kelly.k.toFixed(2)} × Kelly on a ${signedPct(s.kelly.edge)} edge (full Kelly ${pct(s.kelly.kelly)}), the biggest stake of those clear of zero`,
    `About ${s.kelly.betsToSure.toLocaleString()} bets at this edge to be 99% sure of a profit`);
  lines.push('', `${risk.label} risk: ${risk.text}.`);
  return lines.join('\n');
}

// Judging by the calibrated (or predicted-close) edge: fractional Kelly (the
// Risk level's) on its 90% low end at the price taken - the calibration has
// the doubt about the model in it already, and the low end the doubt about
// the calibration (for the close: the close going least our way)
function calStakeCell(r, td) {
  const risk = RISK_LEVELS[stakePrefs.risk] || RISK_LEVELS.medium;
  const close = judgeBy() === 'close';
  const lo = close ? r.close?.edgeLo : r.cal?.bookEdgeLo, name = close ? 'predicted-close edge' : 'calibrated edge';
  const s = lo != null && kellyStake(lo, r.back, commissionOf(r), risk);
  if (!s) return td('<span class="text-gray-500">–</span>', lo != null
    ? `No stake: the ${name}'s 90% low end at the price taken is ${signedPct(lo)}`
    : close ? 'No predicted close for this bet' : 'No calibration for this bet');
  const share = pct(s.frac, s.frac < 0.01 ? 2 : 1);
  const title = [`Stake ${pct(s.frac, 2)} of the bank`, '',
    `${s.k.toFixed(2)} × Kelly on the ${name}'s 90% low end at the price taken, ${signedPct(s.edge)} (full Kelly ${pct(s.kelly)})`,
    `About ${s.betsToSure.toLocaleString()} bets at this edge to be 99% sure of a profit`, '', `${risk.label} risk: ${risk.text}.`].join('\n');
  return td(stakePrefs.balance
    ? `<div class="font-bold text-gray-100">${money(s.frac * stakePrefs.balance)}</div><div class="text-[11px] text-gray-500">${share}</div>`
    : `<span class="font-bold text-gray-100">${share}</span>`, title);
}

function stakeCell(r) {
  const td = (inner, title = '') => `<td class="px-2 py-2 text-right tabular-nums whitespace-nowrap"${title ? ` title="${esc(title)}"` : ''}>${inner}</td>`;
  const notYours = usedWarning(r, r.mine);   // none of the viewer's bookies has it at an edge
  if (notYours) return td('<span class="text-[11px] font-semibold text-amber-300">⚠ –</span>', `No stake: ${notYours[1]}`);
  if (r.mine && bookBasis()) r = takenAtMine(r);   // staked where the viewer would take it
  if (judgeBy() === 'cal' || judgeBy() === 'close') return calStakeCell(r, td);
  if (!model) return td(stakesFailed ? '<span class="text-gray-600">–</span>' : '<span class="bsm-skeleton h-3 w-10 inline-block"></span>',
    stakesFailed ? 'Could not load the settled bets the stake is worked out from' : '');
  // A held listing: staked as at the price it is held at (its edge band and
  // median then, at the model now), taken at the price now. Judging by the
  // best price, the band is that edge's, at the price taken.
  const at = r.held ? { ...r, edge: heldEdgeNow(r) ?? judgedEdge(r), median: r.held.floorPoint[1] }
    : judgeBy() === 'book' ? { ...r, edge: stakeEdgeAt(r, r.back) ?? r.bestEdge } : r;
  const s = stakeFor(liveBet(at), model, stakePrefs.balance);
  const title = stakeTitle(s);
  if (s.reason === 'outlier') return td('<span class="text-[11px] font-semibold text-red-400">Outlier</span>', title);
  if (s.reason === 'behind') return td('<span class="text-[11px] text-red-400/80">Losing</span>', title);
  if (s.reason) return td('<span class="text-gray-500">–</span>', title);
  const share = pct(s.frac, s.frac < 0.01 ? 2 : 1);
  const warn = s.thin ? '<span class="text-amber-400 mr-1" aria-label="not proven yet">⚠</span>' : '';
  return td(s.dollars != null
    ? `<div class="font-bold text-gray-100">${warn}${money(s.dollars)}</div><div class="text-[11px] text-gray-500">${share}</div>`
    : `<span class="font-bold text-gray-100">${warn}${share}</span>`, title);
}

// --- current bets -----------------------------------------------------------

// An upcoming bet at the price chosen: back now, and its open / best odds.
// At the best bookie's price where the bookies name one; Betfair rows (and
// checks from before the best price was kept) at their own. edge stays the
// median's (the value signal the filters read); bookEdge is at the price taken.
// cal: its calibrated chance and edges (calibrate-client.js), once in; close:
// its predicted close and the edge against it (close-model.js), once in.
// All of that is at every bookie's prices, whoever the viewer bets with.
// mine: the best price at the bookies they use (My bookies, use; null: all)
// where that isn't the best of all (usedPrice), for the "yours" lines, the
// stake and the warning where none of theirs has an edge.
function upcomingAt(r, use = prefs.use) {
  const mine = usedPrice(r, use);
  const book = bookBasis() && r.best_book_back != null && r.best_book_edge != null;
  const out = book
    ? { ...r, back: r.best_book_back, bestEdge: r.best_book_edge, open: r.open_book_odds ?? r.open_odds,
        best: r.best_book_odds ?? r.best_odds, median: r.back, atBook: true }
    : { ...r, bestEdge: r.best_book_edge ?? r.edge, open: r.open_odds, best: r.best_odds, median: r.back };
  out.cal = calibrateBet(calib, out, { median: out.median, taken: out.back });
  out.close = closeBet(calib, out, { median: out.median, taken: out.back });
  out.mine = mine;
  return out;
}

// The predicted-close edge's line under a bet's edges, and what it is made of
function closeLine(r) {
  const c = r.close;
  if (!c) return '';
  const title = [`Predicted-close edge at the price taken (${odds(r.back)}): ${signedPct(c.edge)} (90% low end ${signedPct(c.edgeLo)})`,
    `Median ${odds(r.median ?? r.back)} now, predicted ${odds(c.closeBack)} at kickoff: `
    + `${c.move > 0.005 ? 'shortening' : c.move < -0.005 ? 'drifting' : 'about where it is'}, from how prices in this market have moved with the model's view this far out.`,
    `Fair chance at that close, the bookies' margin out: ${pct(c.fair)}.`].join('\n');
  return `<div class="text-[11px] leading-snug" title="${esc(title)}"><span class="text-gray-500">close</span> <span class="font-semibold ${signCls(c.edge)}">${signedPct(c.edge)}</span></div>`;
}

// The calibrated edge's line under a bet's edges, and what it is made of
function calLine(r) {
  if (!r.cal) return '';
  const c = r.cal, w = c.w;
  const title = [`Calibrated edge at the price taken (${odds(r.back)}): ${signedPct(c.bookEdge)} (90% range ${signedPct(c.bookEdgeLo)} to ${signedPct(edgeAtOdds(c.hi, r.back, commissionOf(r)))})`,
    `At the median price: ${signedPct(c.edge)}`,
    `Chance ${pct(c.p)} (90%: ${pct(c.lo)} to ${pct(c.hi)}): the model's ${pct(r.model_prob)} blended with the bookies' (margin out) `
    + `by how far this market's settled bets have trusted a disagreement this size: weight ${w.toFixed(2)} (0: the bookies' chance; 1: the model's).`].join('\n');
  return `<div class="text-[11px] leading-snug" title="${esc(title)}"><span class="text-gray-500">cal</span> <span class="font-semibold ${signCls(c.bookEdge)}">${signedPct(c.bookEdge)}</span></div>`;
}

// "yours" under a bet's price and edge: the best price at the bookies the
// viewer uses (r.mine, usedPrice) where the best of all is at one they don't
const yoursOdds = r => r.mine?.price == null ? '' : `<div class="text-[11px] text-gray-400 leading-snug" title="${esc(`The best price at the bookies you use: ${r.mine.book}`)}">yours <span class="font-semibold ${r.mine.ok ? 'text-amber-400' : 'text-gray-500'}">${odds(r.mine.price)}</span></div>`;
const yoursEdge = r => r.mine?.price == null ? '' : `<div class="text-[11px] leading-snug" title="${esc(`At the best price at the bookies you use, ${odds(r.mine.price)} at ${r.mine.book}`)}"><span class="text-gray-500">yours</span> <span class="font-semibold ${signCls(r.mine.edge)}">${r.mine.ok ? '' : '⚠ '}${signedPct(r.mine.edge)}</span></div>`;

// A bet as taken at the best price at the viewer's bookies (r.mine), for its
// stake. What it is judged by (the filters, sort and edges shown) stays at
// every bookie's prices.
function takenAtMine(r) {
  const at = { ...r, back: r.mine.price };
  return { ...at, cal: calibrateBet(calib, at, { median: r.median, taken: at.back }),
           close: closeBet(calib, at, { median: r.median, taken: at.back }) };
}

// Why a bet doesn't pass the filters at its latest check (a held one's line)
function whyNotNow(r) {
  const key = marketOf(r), fp = fprefs(), edge = judgedEdge(r);
  if (!(edge > 0)) return judgeBy() === 'model' ? 'its edge at the median price is no longer positive (the best price has held)'
    : `its ${judgeLabel(fp)} is no longer positive`;
  if (!inRange(r.median ?? r.back, oddsRangeOf(prefs))) return 'its median price has moved past your odds range';
  const [lo, hi] = edgeRangeOf(fp, key);
  if (edge > hi + 1e-9) return `its ${judgeLabel(fp)} (${signedPct(edge)}) is now above the range set for this market`;
  if (edge < lo - 1e-9) return `its ${judgeLabel(fp)} (${signedPct(edge)}) is now below the range set for this market`;
  return r.outlier ? 'its gap to the other bookies no longer counts as an outlier' : 'it no longer passes your filters';
}

// A held listing's line under the edges: the lowest price it was listed at,
// which the best price is still at or above
function heldLine(r) {
  const h = r.held;
  if (!h) return '';
  const f = h.floorPoint, e = heldEdgeNow(r);
  const title = [`Held: listed at ${odds(h.floor)} ${agoText(f[0])} (median ${odds(f[1])}, edge ${signedPct(f[3])} then`
    + `${e != null && Math.abs(e - f[3]) > 0.0005 ? `, ${signedPct(e)} at the model now` : ''}).`,
    `It passes on its own no longer: ${whyNotNow(r)}. A listed bet stays listed while the best price is at or above the lowest `
    + 'price it was listed at, and drops off when the price falls below it or a model update means that price no longer passes.',
    'Staked as at that price, its edge band then.'].join('\n');
  return `<div class="text-[11px] leading-snug" title="${esc(title)}"><span class="text-sky-300/90 font-semibold">held</span> `
    + `<span class="text-gray-400">≥ ${odds(h.floor)}</span></div>`;
}

// Prices, model and edges each stacked in one cell: the selection cell is
// three or four lines tall anyway, and a phone has room for few columns.
function betRow(r, i) {
  const series = seriesOf(r);
  const mv = lastMove(series);
  return `
    <tr class="group border-t border-gray-700/60 hover:bg-gray-700/20 align-top${canOpen(r) ? ' cursor-pointer' : ''}"${canOpen(r) ? ` data-row="${i}"` : ''}>
      ${gameCell(r)}${selectionCell(r, { fresh: isNew(r) })}
      <td class="px-2 py-2 text-right tabular-nums whitespace-nowrap" title="${esc(historyTitle(r, series, mv))}">
        <div class="font-bold text-amber-400">${odds(r.back)}${moveArrow(mv)}</div>
        <div class="text-[11px] text-gray-400 leading-snug">Open ${odds(r.open)}</div>
        <div class="text-[11px] text-gray-400 leading-snug">Best ${odds(r.best)}</div>
        ${yoursOdds(r)}
        ${historySpark(r, series, { tone: false })}
      </td>
      <td class="hidden sm:table-cell px-2 py-2 text-right tabular-nums whitespace-nowrap">
        <div class="text-gray-200">${pct(r.model_prob)}</div>
        <div class="text-[11px] text-gray-400 leading-snug">Fair ${odds(r.fair_odds)}</div>
      </td>
      <td class="px-2 py-2 text-right tabular-nums whitespace-nowrap">
        <div class="font-bold ${signCls(r.edge)}" title="At the average (median) price">${signedPct(r.edge)}</div>
        <div class="text-[11px] leading-snug" title="At the best bookie's price"><span class="text-gray-500">best</span> <span class="font-semibold ${signCls(r.bestEdge)}">${signedPct(r.bestEdge)}</span></div>
        ${yoursEdge(r)}${calLine(r)}${closeLine(r)}${heldLine(r)}
        <div class="sm:hidden text-[11px] text-gray-500 leading-snug">fair ${odds(r.fair_odds)}</div>
      </td>
      ${stakeCell(r)}
    </tr>`;
}

// A game's alternate lines and totals win and lose with its standard one, so
// at most one line is shown per game, market and side. With no odds range
// typed that is the bookies' standard line; with one, the standard line when
// its price fits, else the alternate nearest it that does (lineSideKey: an
// NHL total's settlement rule a market of its own). An alternate with no
// standard line to be near (main_line: the NFL yards props' ladders, which
// are for the Multi Generator) isn't shown.
function oneLinePerSide(rows, oddsTyped) {
  if (!oddsTyped) return rows.filter(r => !r.alternate);
  const key = lineSideKey;
  const standard = new Set(rows.filter(r => !r.alternate).map(key));
  const nearest = new Map();
  for (const r of rows) {
    if (!r.alternate || standard.has(key(r)) || r.main_line == null) continue;
    const dist = r.main_line == null ? Infinity : Math.abs(r.line - r.main_line);
    const best = nearest.get(key(r));
    if (!best || dist < best.dist || (dist === best.dist && r.edge > best.r.edge)) nearest.set(key(r), { r, dist });
  }
  const shownAlts = new Set([...nearest.values()].map(b => b.r));
  return rows.filter(r => !r.alternate || shownAlts.has(r));
}

// The list refreshes every couple of minutes; a game that has started since
// drops out at once
const notStarted = r => Date.parse(r.kickoff) > Date.now();

// The bets the list can show: the rows, and the tracked bets no longer among
// them (dropped), which a held listing can keep
function candidates() {
  const keys = new Set(bets.map(rowKey));
  return [...bets, ...dropped.filter(r => !keys.has(rowKey(r)))];
}
// A bet at the price chosen (upcomingAt) if the list shows it: it passes the
// market filters, or its listing is held (held: heldNow's, kept on the row);
// else null
function listedAt(raw, use = prefs.use) {
  const r = upcomingAt(raw, use);
  if (passesFilters(r)) return r;
  if (raw.gone_at) return null;
  const h = holdOf(raw, false);
  return h?.held ? { ...r, held: h } : null;
}

// The upcoming bets the list shows under the sport / day / My Teams / market
// filters (passing or held), at the price chosen, one line per side (any tab)
const upcomingRows = (use = prefs.use) => oneLinePerSide(candidates().filter(r => notStarted(r) && passes(r) && passesDay(r))
                                          .map(r => listedAt(r, use)).filter(Boolean), oddsTyped(prefs));

// --- one bookie ---------------------------------------------------------------
// The Bookie filter (prefs.bookFilter; null: every bookie): only the upcoming
// bets with value at that bookie's own price, judged as Filters judges, each
// shown and staked at it as My bookies -> Use would with only it ticked. All
// bookies leaves the list, and My bookies, as they are.
const BETFAIR = 'Betfair Exchange';
const isExchange = r => !(r.market_id || '').startsWith('oddsapi:');

// An upcoming bet (upcomingAt) at one bookie's price: { price, edge (the
// judged edge there) }, null where it doesn't price it
function atBook(r, book) {
  const price = book === BETFAIR ? (isExchange(r) ? r.median : null)
    : isExchange(r) ? null : r.books?.find(([b]) => b === book)?.[1] ?? null;
  if (price == null) return null;
  const at = { ...r, back: price };
  const edge = judgeBy() === 'cal' ? calibrateBet(calib, at, { median: r.median, taken: price })?.bookEdge
    : judgeBy() === 'close' ? closeBet(calib, at, { median: r.median, taken: price })?.edge
    : edgeAtPrice(price, { median: r.median, edge: r.edge, best: r.best_book_back, bestEdge: r.best_book_edge, prob: r.model_prob });
  return { price, edge: edge ?? null };
}

// Whether a bet is listed at one bookie's price (atBook): value there, or
// (a held listing) that price at or above the one it is held at
const okAt = (r, at) => !!at && (at.edge > 0 || (!!r.held && at.price >= r.held.floor - 1e-9));

// The upcoming bets the list shows: with a bookie chosen, those with value
// there. Its price has the edge Filters judges by, whatever the model's own
// there (mine.edge) says, so no ⚠ for it.
function listedRows() {
  const book = prefs.bookFilter;
  if (!book) return upcomingRows();
  return upcomingRows(book === BETFAIR ? null : [book]).map(r => ({ ...r, atBookie: atBook(r, book) }))
    .filter(r => okAt(r, r.atBookie))
    .map(r => (r.mine ? { ...r, mine: { ...r.mine, ok: true } } : r));
}

// The Bookie select: every bookie known or pricing a bet now, the exchange,
// and how many of the tab's bets have value at each. Upcoming only.
function renderBookFilter() {
  $('bookie-wrap').classList.toggle('hidden', view !== 'upcoming');
  if (view !== 'upcoming') return;
  const kinds = TABS.find(t => t.key === tab).kinds;
  const counts = {};
  const add = (r, b) => { if (okAt(r, atBook(r, b))) counts[b] = (counts[b] || 0) + 1; };
  for (const r of upcomingRows()) {
    if (!kinds.includes(r.market_kind)) continue;
    if (isExchange(r)) add(r, BETFAIR);
    else for (const [b] of r.books || []) add(r, b);
  }
  const chosen = prefs.bookFilter;
  const names = [...new Set([...KNOWN_BOOKS, ...bets.flatMap(r => (r.books || []).map(([b]) => b)), BETFAIR,
                             ...(chosen ? [chosen] : [])])]
    .sort((a, b) => bookLabel(a).localeCompare(bookLabel(b), undefined, { sensitivity: 'base' }));
  $('bookie-filter').innerHTML = `<option value="">All bookies</option>` + names.map(b =>
    `<option value="${esc(b)}"${b === chosen ? ' selected' : ''}>${esc(bookLabel(b))} (${counts[b] || 0})</option>`).join('');
}

// --- new since last looked ------------------------------------------------------
// Every bet that passed the filters, with when it first did (this browser):
// a "New" chip for half an hour, and an alert (when switched on) for one
// that appears at a refresh. A bet that starts passing because the filters
// changed isn't new.
const SEEN_KEY = 'bsm_bb_seen';
const NEW_MS = 30 * 60_000;
const rowKey = r => `${r.market_id}|${r.selection_id}|${r.line ?? ''}`;
let seen = (() => { try { return JSON.parse(localStorage.getItem(SEEN_KEY)) || {}; } catch { return {}; } })();

// Marks rows as seen -> the ones not seen before (none when silent, or the
// very first time this browser looks)
function noteSeen(rows, silent = false) {
  const now = Date.now();
  const first = !Object.keys(seen).length;
  const fresh = [];
  let changed = false;
  for (const r of rows) {
    const k = rowKey(r);
    if (seen[k]) continue;
    seen[k] = [silent || first ? 0 : now, Date.parse(r.kickoff) || 0];
    changed = true;
    if (!silent && !first) fresh.push(r);
  }
  for (const [k, [, ko]] of Object.entries(seen)) if (ko < now) { delete seen[k]; changed = true; }
  if (changed) try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* storage unavailable */ }
  return fresh;
}
const isNew = r => { const s = seen[rowKey(r)]; return !!(s && s[0] && Date.now() - s[0] < NEW_MS); };

function renderBets() {
  const kinds = TABS.find(t => t.key === tab).kinds;
  const sortBy = SORTS.includes($('sort-by').value) ? $('sort-by').value : 'best';
  const inTab = bets.filter(r => kinds.includes(r.market_kind));
  const rows = listedRows().filter(r => kinds.includes(r.market_kind));
  const book = prefs.bookFilter;
  const atText = book ? ` at ${bookLabel(book)}` : '';
  const body = $('bets-body');
  let summary = '';
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="6" class="px-2 py-8 text-center text-sm text-gray-500">${
      !inTab.length ? 'No value found in these markets at the last check.'
        : book ? `No bets with value${atText} under these filters.` : 'No bets match these filters.'}</td></tr>`;
  } else {
    // Outliers in among the rest, by the same order. Start time: games
    // starting together grouped, each one's bets highest odds first (at the
    // bookie chosen, else yours where that isn't the best, else the price on top)
    const takenPrice = r => r.atBookie?.price ?? r.mine?.price ?? r.back;
    const since = sortBy === 'listed' ? new Map(rows.map(r => [r, listingSince(r)])) : null;
    const order = {
      best: (a, b) => desc(a.bestEdge, b.bestEdge) || b.edge - a.edge,
      edge: (a, b) => b.edge - a.edge,
      time: (a, b) => byTime(a, b) || gameKey(a).localeCompare(gameKey(b)) || desc(takenPrice(a), takenPrice(b)) || b.edge - a.edge,
      listed: (a, b) => desc(since.get(a), since.get(b)) || desc(a.bestEdge, b.bestEdge) || b.edge - a.edge,
    }[sortBy];
    rows.sort(order);
    loadLogs(rows);
    body.innerHTML = rows.map(betRow).join('');
    summary = `${rows.length} selection${rows.length === 1 ? '' : 's'}${atText}`;
  }
  shown = rows;
  $('status').textContent = summary && `${summary} · sorted by ${SORT_LABELS[sortBy]}`;
  // Scorer prices and match / total prices come from different places
  // Rows that count bookmakers in the market name ("6 AU books") are bookmaker
  // prices; the rest are Betfair's
  const bookNote = 'Where the market names bookmakers ("6 AU books"), bookie odds are '
    + (bookBasis() ? 'the best price any one of them offers, '
      : 'the median price across them, ')
    + 'with the best price at the bookies you use and who has it, your favourites\' prices (★) and the median under the selection '
    + '(My bookies sets both; open a bet for every bookie\'s price and the edge at each). Every bet is judged at every bookie\'s prices, '
    + 'whoever you bet with: the median across all of them says whether it has value. '
    + (prefs.use == null ? '' : 'Where the best price is at a bookie you don\'t use, "yours" gives the best of yours and the edge there, '
      + 'the stake is at it, and ⚠ marks a bet none of your bookies has at an edge. ')
    + '(Filters → Price chooses which the edges, stakes and track record use). They are refreshed up to every 15 minutes close '
    + 'to the start, but can still have moved: check the price before betting. Alternate lines and totals ("Alt Line") only show '
    + 'with an odds range set, one per game and side: the standard line wins and loses with them. '
    + 'Scorer and player prop prices assume the player takes the field (bookmakers void the bet if he does not). '
    + 'A Gap chip marks one bookie well above the rest (against the median of the others; bookies on one price feed count once): '
    + "tap it for the prices and how bets like it have done. ⚡ Outlier: a gap its market's ⚡ rule in Filters counts, judged apart for "
    + "a model edge at the median price, an edge only at the outlier price and no edge. Where they've paid (the default) counts each "
    + "from the gap at which its settled outlier bets have made the most profit, and none where they have lost or are still too few to judge; "
    + 'Custom counts the gaps you choose. Outliers are listed even without a model edge or the market switched on, within the odds '
    + 'range; Filters → Outliers only lists nothing else.';
  const stakeNote = ' Stake: a share of the bank, sized off the low end of what settled bets like it have returned (its market\'s bets '
    + 'in the same edge band, as the analysis page bands them): the Risk level\'s fraction of Kelly on the low end at its own confidence, '
    + 'smaller fractions on the low end at two less sure levels when only those are a profit. None until one of them is, and none past the edge or odds '
    + `where bets have turned to losing again (outliers). ⚠ marks a stake resting on fewer than ${RULE_MIN_BETS} bets over ${RULE_MIN_GAMES} games: not proven yet.`;
  const exchangeNote = 'Other bookie odds are the best back price on the Betfair Exchange at the last check (delayed, and '
    + 'they will have moved): use them as a guide to where the value is. Their edge allows for Betfair commission.';
  $('method-note').textContent = tab === 'scorers' || tab === 'props' ? bookNote : `${bookNote} ${exchangeNote}`;
  $('method-note').textContent += stakeNote + ' The list refreshes every 2 minutes while the page is open; New marks a bet listed '
    + 'in the last half hour. A listed bet stays listed ("held") while the best price is at or above the lowest price it was listed at, '
    + 'even once its edge or its price has moved past your ranges or an outlier gap has closed. Below the list, No longer value: '
    + "bets you could have seen listed under your filters earlier that aren't now: the price fell below the lowest it was listed at, "
    + 'a model update means that price no longer passes, or it left the board.';
  renderDropped();
}

// --- no longer value ----------------------------------------------------------
// Tracked bets of games not started that the list showed under the current
// filters at an earlier check and doesn't now: /api/best_bets rows that fail
// the filters now, and its dropped list (median edge gone, or no longer
// priced). Each check in a bet's history is judged as the list judged it.
function droppedRows() {
  const kinds = TABS.find(t => t.key === tab).kinds;
  const listedNow = new Set(upcomingRows().map(rowKey));
  const out = [];
  for (const r of candidates().filter(b => !b.alternate && !listedNow.has(rowKey(b)))) {
    if (!notStarted(r) || !kinds.includes(r.market_kind) || !passes(r) || !passesDay(r)) continue;
    const listing = listingOf(r, nowOrGone(r));
    if (listing.ever) out.push({ ...upcomingAt(r), listing, hold: r.gone_at ? null : holdOf(r, false) });
  }
  return out.sort(byTime);
}

// [chip, why]: what keeps it off the list now
function droppedReason(r) {
  const key = marketOf(r);
  if (r.gone_at && r.close_line != null && r.close_line !== r.line) {
    const lc = lineMoved(r) ? closeAt(r, prefs.basis).back : null;
    return ['Line moved', `The bookies moved the line to ${lineText(r, r.close_line)} (${ptsText(r, r.line_pts)} for this bet) `
      + `at ${kickoffText(r.gone_at)}` + (lc ? `. At this bet's ${lineText(r, r.line)} that is worth about ${odds(lc)} now `
      + `(${{ alt: "the bookies' alternate line", model: "the new line's price, moved back by the model's chances at the two lines", approx: "the new line's price, moved back by the model's chances at the two lines" }[r.lc_src]})` : '')];
  }
  if (r.gone_at) return ['Off the board', `Not in the latest check since ${kickoffText(r.gone_at)}: the bookies took it down or moved the line`];
  // A listing is held while the best price stays at or above the lowest
  // price it was listed at that still passes at the model now
  const h = r.hold, now = takenNow(r);
  if (h?.ever && h.floorThen != null) {
    const at = judgeBy() === 'model' && h.floorThenPoint ? (() => {
      const q = rejudgeAt(h.floorThenPoint, impliedProb(nowPoint(r), commissionOf(r)), commissionOf(r));
      return `: at the model now its edge at ${odds(q[1])} (the median then) would be ${signedPct(q[3])}`;
    })() : '';
    if (h.floor == null) return ['Model update', `The model has been updated since it was listed, and the prices it was listed at `
      + `(down to ${odds(h.floorThen)}) don't pass your filters any more${at}`];
    if (now < h.floor - 1e-9) {
      return now >= h.floorThen - 1e-9
        ? ['Model update', `The model has been updated since it was listed: the lowest price it was listed at that still passes is `
          + `${odds(h.floor)}, and the best price now, ${odds(now)}, is below it`]
        : ['Price fell', `The best price now, ${odds(now)}, is below ${odds(h.floor)}, the lowest price it was listed at`];
    }
  }
  const edge = judgedEdge(r);
  if (!(edge > 0)) return ['No edge now', judgeBy() === 'cal' ? 'Its calibrated edge at the price taken is no longer positive'
    : judgeBy() === 'close' ? 'Its edge against the predicted close, at the price taken, is no longer positive'
    : judgeBy() === 'book' ? "Its edge at the best bookie's price is no longer positive"
    : 'Its edge at the median price is no longer positive'];
  if (!inRange(r.median ?? r.back, oddsRangeOf(prefs))) return ['Odds out of range', 'Its median price is outside your odds range'];
  if (!inRange(edge, edgeRangeOf(fprefs(), key))) return ['Edge out of range', 'Its edge is outside the range you set for this market'];
  return ['Off your filters', ''];
}

// A dropped bet's prices: { was (its last listed point), wasPrice (at the
// price basis), gone (off the board), lc (a moved line: about what its own
// line is worth now, from the new line's price) }
function droppedPrices(r) {
  const was = r.listing.lastPoint;
  const gone = !!r.gone_at;
  return { was, wasPrice: bookBasis() ? (was[2] ?? was[1]) : was[1], gone,
           lc: gone && lineMoved(r) ? closeAt(r, prefs.basis).back : null };
}

// Laid out as the list's rows (betRow), with what the price and the edge were
// when last listed under each, and the Listed column where the list has
// Stake. Off the board the price and edges aren't on offer: – (a moved line:
// ≈ what its own line is worth now).
function droppedRow(r, i) {
  const { was, wasPrice, gone, lc } = droppedPrices(r);
  const [chip, why] = droppedReason(r);
  const priceNow = lc ? `<span title="About what this bet's line is worth now: ${esc(why)}">≈${odds(lc)}</span>` : gone ? '–' : odds(r.back);
  const series = seriesOf(r);
  const mv = lastMove(series);
  const listed = `Listed under your filters for ${spanText(r.listing.secs)} in all, until ${agoText(r.listing.lastEnd)}`;
  const title = historyTitle(r, series, mv, { now: gone ? 'when last priced' : 'now',
    extra: [`Was ${odds(wasPrice)}: the price when it was last listed, ${agoText(r.listing.lastEnd)}.`] });
  return `
    <tr class="group border-t border-gray-700/60 hover:bg-gray-700/20 align-top${canOpen(r) ? ' cursor-pointer' : ''}"${canOpen(r) ? ` data-row="${i}"` : ''}>
      ${gameCell(r)}${selectionCell(r)}
      <td class="px-2 py-2 text-right tabular-nums whitespace-nowrap" title="${esc(title)}">
        <div class="font-bold ${gone && !lc ? 'text-gray-500' : 'text-amber-400'}">${priceNow}${gone ? '' : moveArrow(mv)}</div>
        <div class="text-[11px] text-gray-400 leading-snug">Open ${odds(r.open)}</div>
        <div class="text-[11px] text-gray-400 leading-snug">Best ${odds(r.best)}</div>
        <div class="text-[11px] text-gray-400 leading-snug">Was ${odds(wasPrice)}</div>
        ${gone ? '' : yoursOdds(r)}
        ${historySpark(r, series)}
      </td>
      <td class="hidden sm:table-cell px-2 py-2 text-right tabular-nums whitespace-nowrap">
        <div class="text-gray-200">${pct(r.model_prob)}</div>
        <div class="text-[11px] text-gray-400 leading-snug">Fair ${odds(r.fair_odds)}</div>
      </td>
      <td class="px-2 py-2 text-right tabular-nums whitespace-nowrap">
        <div class="font-bold ${gone ? 'text-gray-500' : signCls(r.edge)}" title="At the average (median) price${gone ? ': not priced now' : ''}">${gone ? '–' : signedPct(r.edge)}</div>
        ${gone ? '' : `<div class="text-[11px] leading-snug" title="At the best bookie's price"><span class="text-gray-500">best</span> <span class="font-semibold ${signCls(r.bestEdge)}">${signedPct(r.bestEdge)}</span></div>
        ${yoursEdge(r)}${calLine(r)}${closeLine(r)}`}
        <div class="text-[11px] leading-snug" title="At the average (median) price when it was last listed"><span class="text-gray-500">was</span> <span class="font-semibold ${signCls(was[3])}">${signedPct(was[3])}</span></div>
        <div class="sm:hidden text-[11px] text-gray-500 leading-snug">fair ${odds(r.fair_odds)}</div>
      </td>
      <td class="px-2 py-2 text-right whitespace-nowrap" title="${esc([why, listed].filter(Boolean).join('\n'))}">
        <span class="inline-block rounded border border-gray-600 px-1 text-[10px] font-semibold text-gray-300">${esc(chip)}</span>
        <div class="mt-0.5 text-[11px] text-gray-400 leading-snug">for ${spanText(r.listing.secs)}</div>
        <div class="text-[11px] text-gray-500 leading-snug">until ${agoText(r.listing.lastEnd)}</div>
      </td>
    </tr>`;
}

function renderDropped() {
  const rows = droppedRows();
  $('dropped-wrap').classList.toggle('hidden', !rows.length);
  $('dropped-count').textContent = rows.length ? `${rows.length} bet${rows.length === 1 ? '' : 's'}` : '';
  $('dropped-body').innerHTML = rows.map(droppedRow).join('');
  droppedShown = rows;
}

const booksNote = (lead, books) => books.length ? `${lead} ${books.map(b => `${b.book} ${odds(b.price)}`).join(', ')}. ` : '';

// The bet's details: every bookie's price (books), the highest first, the
// viewer's favourites starred and the bookies they don't use greyed, each
// against the best price at the ones they use and with the model's edge
// there (edgeAtPrice). when: which check the prices are from.
function booksTableHtml(r, ref, when) {
  if (!r.books?.length) return '';
  const favs = new Set(prefs.books);
  const top = r.books.find(([b]) => usesBook(prefs.use, b))?.[1] ?? r.books[0][1];
  const th = 'px-1.5 py-1 font-semibold text-gray-400 whitespace-nowrap';
  const td = 'px-1.5 py-1.5 text-right tabular-nums';
  const row = (name, p, e, { fav = false, median = false, used = true } = {}) => {
    const best = !median && used && p === top;
    return `
    <tr class="border-t ${median ? 'border-gray-600' : 'border-gray-700/60'}${fav ? ' bg-amber-400/5' : ''}${used ? '' : ' opacity-50'}">
      <td class="px-1.5 py-1.5 whitespace-nowrap ${median ? 'text-gray-400' : fav ? 'text-gray-100 font-semibold' : 'text-gray-300'}">${fav ? `${STAR} ` : ''}${esc(name)}</td>
      <td class="${td} ${best ? 'font-semibold text-amber-400' : 'text-gray-200'}">${odds(p)}</td>
      <td class="${td} text-gray-400">${best ? 'best' : signedPct(p / top - 1)}</td>
      <td class="${td} ${signCls(e)}">${signedPct(e)}</td>
    </tr>`;
  };
  const missing = prefs.books.filter(b => !r.books.some(([x]) => x === b));
  const unused = prefs.use != null && r.books.some(([b]) => !usesBook(prefs.use, b));
  return `
    <div class="mt-4">
      <div class="flex items-baseline justify-between gap-2 mb-1">
        <h3 class="text-xs font-semibold text-gray-400 uppercase tracking-wider">Price at each bookie</h3>
        <span class="text-[11px] text-gray-400">${esc(when)}</span>
      </div>
      <table class="w-full text-xs">
        <thead><tr>
          <th class="${th} text-left">Bookie</th><th class="${th} text-right">Odds</th>
          <th class="${th} text-right" title="${prefs.use == null ? 'How far the price is from the best one'
            : 'How far the price is from the best at the bookies you use'}">vs best</th>
          <th class="${th} text-right" title="The model's expected return per unit staked at that price">Edge</th>
        </tr></thead>
        <tbody>${r.books.map(([b, p]) => row(bookLabel(b), p, edgeAtPrice(p, ref), { fav: favs.has(b), used: usesBook(prefs.use, b) })).join('')}
          ${ref.median == null ? '' : row('Median', ref.median, ref.edge, { median: true })}</tbody>
      </table>
      <p class="mt-1 text-[11px] text-gray-500">${[
        unused ? "Greyed: bookies you don't use (My bookies)." : '',
        missing.length ? `${STAR} No price from ${esc(missing.map(bookLabel).join(', '))}.` : '',
        prefs.books.length ? '' : 'Star your favourite bookies in My bookies to see them beside the best price on every bet.',
      ].filter(Boolean).join(' ')}</p>
    </div>`;
}

function openStats(r) {
  const g = r.game;   // live and recent rows only
  const settledRow = g && r.result != null;   // recent rows
  const d = !g && r.listing ? droppedPrices(r) : null;   // No longer value rows only (live ones have a listing too)
  const [chip, why] = d ? droppedReason(r) : [];
  const basisLabel = bookBasis() ? 'best bookie' : 'average';
  // The bookies' prices are from the last check before kickoff on Live, else the latest
  const ref = g ? { median: r.close_back, edge: r.close_edge, best: r.close_book_back, bestEdge: r.close_book_edge, prob: r.model_prob }
    : { median: r.median, edge: r.edge, best: r.best_book_back, bestEdge: r.best_book_edge, prob: r.model_prob };
  const at = r.checked_at ? agoText(Date.parse(r.checked_at) / 1000) : '';
  const when = g ? 'at the last check before kickoff' : d?.gone ? `when last priced${at ? `, ${at}` : ''}` : `at the latest check${at ? `, ${at}` : ''}`;
  openPlayerStats({
    sport: r.sport, gameId: r.game_id, playerId: r.player_id,
    name: r.player_id != null ? r.selection_name : selectionText(r),
    team: teamOf(r), teams: { home: r.home_team, away: r.away_team },
    subtitle: `${SPORT_LABELS[r.sport]} · ${r.home_team} v ${r.away_team} · ${g
      ? `${g.home != null ? `${g.home}–${g.away} ` : ''}${gameState(r)}` : kickoffText(r.kickoff)}`,
    tiles: settledRow ? [
      { label: `Odds (${LIVE_STAGE_LABELS[basis()]})`, value: odds(r.back), cls: 'text-amber-400', sub: `Avg ${odds(r.prices.avg)} · Open ${odds(r.prices.open)} · Best ${odds(r.prices.best)} · Close ${odds(r.prices.close)}` },
      { label: 'Model at kickoff', value: pct(r.model_prob), sub: `expected ${signedPct(r.edge)}` },
      { label: 'Result', value: (LIVE_STATUS[r.live.status] || LIVE_STATUS.unknown)[0], sub: r.live.detail || '' },
      { label: 'Return', value: r.live.status === 'void' ? '–' : units(r.ev), cls: r.live.status === 'void' ? 'text-gray-500' : signCls(r.ev),
        sub: 'per unit staked' },
    ] : g ? [
      { label: `Odds (${LIVE_STAGE_LABELS[basis()]})`, value: odds(r.back), cls: 'text-amber-400', sub: `Avg ${odds(r.prices.avg)} · Open ${odds(r.prices.open)} · Best ${odds(r.prices.best)} · Close ${odds(r.prices.close)}` },
      { label: 'Model at kickoff', value: pct(r.model_prob) },
      { label: 'Chance now', value: pct(r.live.p_win), sub: (LIVE_STATUS[r.live.status] || LIVE_STATUS.unknown)[0] },
      { label: 'Live EV', value: signedPct(r.ev), cls: signCls(r.ev) },
    ] : d ? [
      { label: `Odds now (${basisLabel})`, value: d.lc ? `≈${odds(d.lc)}` : d.gone ? '–' : odds(r.back),
        cls: d.gone && !d.lc ? 'text-gray-500' : 'text-amber-400', sub: `Open ${odds(r.open)} · Best ${odds(r.best)} · was ${odds(d.wasPrice)} when listed` },
      { label: 'Model', value: pct(r.model_prob) },
      { label: 'Fair odds', value: odds(r.fair_odds) },
      { label: 'Edge now', value: d.gone ? '–' : signedPct(r.edge), cls: d.gone ? 'text-gray-500' : signCls(r.edge),
        sub: `average price · ${d.gone ? '' : `${signedPct(r.bestEdge)} at the best · `}was ${signedPct(d.was[3])} when listed` },
    ] : [
      { label: `Bookie odds (${basisLabel})`, value: odds(r.back), cls: 'text-amber-400',
        sub: `Open ${odds(r.open)} · Best ${odds(r.best)}${r.mine?.price != null ? ` · yours ${odds(r.mine.price)}` : ''}` },
      { label: 'Model', value: pct(r.model_prob) },
      { label: 'Fair odds', value: odds(r.fair_odds) },
      { label: 'Edge', value: signedPct(r.edge), cls: signCls(r.edge),
        sub: `average price · ${signedPct(r.bestEdge)} at the best${r.mine?.price != null ? ` · ${signedPct(r.mine.edge)} at yours` : ''}` },
    ],
    note: `${selectionText(r)} — ${r.market_name}. `
      + (!g && !d?.gone && usedWarning(r, r.mine) ? `⚠ ${usedWarning(r, r.mine)[1]} ` : '')
      + (d ? `No longer value (${chip.toLowerCase()})${why ? `: ${why}` : ''}. Listed ${spanText(r.listing.secs)}, until ${agoText(r.listing.lastEnd)}. ` : '')
      + (g || d?.gone || r.books?.length || !r.best_book || r.best_book_back == null ? ''
        : `Best price ${odds(r.best_book_back)} at ${r.best_book}; median ${odds(r.median)}. `)
      + (g ? booksNote('Best price before kickoff at', liveBooks(r).books) : '')
      + (r.player_id != null ? 'Price assumes the player takes the field.' : ''),
    extra: booksTableHtml(r, ref, when),
  });
}

// --- live -------------------------------------------------------------------
// /api/best_bets/live: every tracked bet whose game has started, until it
// settles, with the score and where the bet stands (best_bets_live.py on the
// backend: won / lost as soon as nothing can change it, else its chance from
// here on the pre-game model). Refreshed every 30 s while the Live view is up
// and the tab visible (the backend caches 20 s), otherwise every 2 minutes for
// the count on the Live tab.

const LIVE_MS = 30_000;
const LIVE_IDLE_MS = 120_000;
let liveData = null;       // /api/best_bets/live (null until loaded)
let liveFailed = false;
let liveLoadedAt = 0;
let liveTimer = 0;
let liveShown = [];        // the live rows on show, in order (data-row indexes it)

// The Odds at choice: which of a bet's prices its edge, EV and the filters
// use. 'avg' (the default): the time-weighted average while its median edge
// was positive, the price a bet taken at any moment it was listed got on average
const basis = () => LIVE_STAGES.includes($('odds-basis').value) ? $('odds-basis').value : 'avg';

// [badge, classes]; the settled-looking ones are final or locked
const LIVE_STATUS = {
  won:          ['Won ✓', 'bg-green-500/20 text-green-300 border-green-500/50'],
  lost:         ['Lost ✗', 'bg-red-500/20 text-red-300 border-red-500/50'],
  push:         ['Push', 'text-gray-300 border-gray-600'],
  half_won:     ['Half won', 'bg-green-500/10 text-green-300 border-green-500/40'],
  half_lost:    ['Half lost', 'bg-red-500/10 text-red-300 border-red-500/40'],
  winning:      ['Winning', 'text-green-400 border-green-500/40'],
  half_winning: ['Half winning', 'text-green-400 border-green-500/30'],
  losing:       ['Losing', 'text-red-400 border-red-500/40'],
  half_losing:  ['Half losing', 'text-red-400 border-red-500/30'],
  level:        ['Level', 'text-gray-300 border-gray-600'],
  needs:        ['Needs', 'text-amber-300 border-amber-500/40'],
  void:         ['Void', 'text-gray-400 border-gray-600'],
  pending:      ['Not started', 'text-gray-400 border-gray-700'],
  snaps:        ['Snap counts?', 'text-amber-300 border-amber-500/40'],
  unknown:      ['No live data', 'text-gray-500 border-gray-700'],
};
const LOCKED = new Set(['won', 'lost', 'push', 'half_won', 'half_lost']);

// A live pick as the shared filters and cells read it: its average-with-value
// / open / best / close prices at the price chosen in Filters (the best
// bookie's where one was recorded, else the median), back and edge at the one
// chosen in Odds at (a price not recorded - an opening price that was only a
// Betfair placeholder, a window from before it was kept - falls back to the
// price it was first flagged at), ev = expected return per unit from here, sd
// = the spread of that return. Its edge, what the filters read, is at the
// median price of that stage, as the upcoming bets' is.
function liveBetAt(p) {
  // An outlier pick whose median edge was never positive has no value window:
  // its average is over the time it showed as an outlier under the Filters'
  // outlier rules (its window, out_window), at the best price or the median
  const ot = p.avg_back == null ? (k => k?.length ? windowTake(p.out_window, k) : null)(outKeys(p)) : null;
  const at = stage => (stage === 'avg' && ot ? (bookBasis() ? ot.taken : ot.median ?? ot.taken)
    : (bookBasis() ? p[`${stage}_book_back`] : null) ?? p[`${stage}_back`]);
  const prices = Object.fromEntries(LIVE_STAGES.map(s => [s, at(s)]));
  const back = prices[basis()] ?? at('flagged');
  const edgeAt = o => p.model_prob == null || o == null ? null : p.model_prob * (o - 1) * (1 - p.commission) - (1 - p.model_prob);
  const net = (back - 1) * (1 - p.commission);
  const edge = edgeAt(back);
  // What the filters read: the median price and the edge at it
  const avgBack = (basis() === 'avg' && ot ? ot.median : p[`${basis()}_back`]) ?? p.flagged_back;
  const avgEdge = edgeAt(avgBack);
  // (an outlier pick's average: its outlier price, the best bookie's)
  const bestEdge = edgeAt((basis() === 'avg' && ot ? ot.taken : p[`${basis()}_book_back`]) ?? avgBack);
  // Calibrated: the stage's price judged by the calibrated chance at kickoff,
  // and (judging by it) the live chance moved by the same amount the
  // calibration moved the model's at kickoff
  const cal = calibrateBet(calib, p, { modelProb: p.model_prob, median: avgBack, taken: back });
  const close = firstClose(p);
  let { p_win: w, p_lose: l } = p.live;
  if (judging() && cal && w != null && l != null && w > 0 && l > 0 && !LOCKED.has(p.live.status)) {
    const push = p.live.p_push || 0;
    const q = sigmoid(logit(w / (1 - push)) + logit(cal.p) - logit(p.model_prob));
    w = (1 - push) * q;
    l = (1 - push) * (1 - q);
  }
  const ev = w == null ? null : w * net - l;
  const sd = w == null ? null : Math.sqrt(Math.max(0, w * net * net + l - ev * ev));
  return { ...p, prices, back, edge, avgBack, avgEdge, bestEdge, cal, close, ev, sd, chance: w };
}

// Whether a live pick was listed under the current filters at a check before
// kickoff, judged as the list judged it then (best-bets-history.js
// listedInfo), or null when it has no history to tell by
const liveEnd = p => Math.min(Date.parse(p.kickoff), p.gone_at ? Date.parse(p.gone_at) : Infinity) / 1000;
const liveListing = p => !hasHistory(p.history) ? null : listingOf(p, liveEnd(p));

// The bookies that had the best price before kickoff while the list showed
// it (bestBooks); a history naming none: the bookie at its highest price
function liveBooks(r) {
  const b = bestBooks(r, liveEnd(r));
  return b.books.length || !r.best_book || r.best_book_back == null ? b
    : { books: [...bookNames(r)].map(book => ({ book, price: r.best_book_back, secs: null })), when: '(only the one at its highest price is known)' };
}

// Shown or not, the tracked bets the list never showed: Live's and Recent's
const LIVE_ALL_KEY = 'bsm_bb_live_all';
let liveShowAll = (() => { try { return sessionStorage.getItem(LIVE_ALL_KEY) === '1'; } catch { return false; } })();

// Each source row's candidate (liveBetAt and its listing), kept while what
// they're worked out from is unchanged - Filters, the Odds at choice, the
// calibration and the outlier fits: replaying Recent's 30 days of price
// histories through the filters takes ~0.4 s, and the page redraws far more
// often than those change (a Live poll brings new rows, so new entries)
const candMemo = new WeakMap();   // /live, /recent or archive row -> { sig, cand }
const objIds = new WeakMap();
let objSeq = 0;
const objId = o => (o && typeof o === 'object' ? objIds.get(o) ?? (objIds.set(o, ++objSeq), objSeq) : String(o));
const candSig = () => `${JSON.stringify(prefs)}|${basis()}|${objId(calib)}|${objId(fits)}`;
function candidateOf(p, sig) {
  const kept = candMemo.get(p);
  if (kept && kept.sig === sig) return kept.cand;
  const r = liveBetAt(p);
  const listing = liveListing(r);
  const cand = { ...r, listing, listed: listing ? listing.ever : passesFilters(r) };
  candMemo.set(p, { sig, cand });
  return cand;
}

// The tracked picks (/live or /recent rows) that pass the sport / My Teams
// filters, each with whether it was listed under the market filters before
// kickoff (a pick with no history: whether it passes them at the Odds at stage)
function trackedCandidates(data) {
  if (!data) return [];
  const sig = candSig();
  return data.rows.filter(passes).map(p => candidateOf(p, sig));
}
const liveCandidates = () => trackedCandidates(liveData);

// One bet per game market or player stat, as the analysis counts them
// (roi-stats.js onePerMarket): a main line that moved leaves a pick at each
// line it showed value at (Under 8.5 yds, then Under 9.5), and only one of
// them is the bet. The line priced over the most checks (the first priced on
// a tie: rows in selection id order, as /analysis sends them), then its side
// with the best median edge while it showed value. Picked before the filters,
// as the analysis does. Outlier-price-only picks (no avg price) are kept one
// per selection, as the analysis's outlier track counts them.
function onePerProp(rows) {
  const value = rows.filter(r => r.avg_back != null).sort((a, b) => (a.ps_id ?? 0) - (b.ps_id ?? 0));
  // Tracked rows carry no source: a bookmaker's market id is 'oddsapi:...'
  const source = r => (r.market_id || '').startsWith('oddsapi:') ? 'book' : 'betfair';
  const kept = new Set(onePerMarket(value.map(r => ({ prop: propKey(r), market: marketKey(r), source: source(r),
                                                       checks: r.n_checks, edge: r.avg_edge, row: r }))).map(b => b.row));
  return rows.filter(r => r.avg_back == null || kept.has(r));
}

// The tracked rows on show, one bet per market (any tab): those listed before
// kickoff, and with "show all" the rest too
const trackedAll = cands => oneLinePerSide(onePerProp(cands).filter(r => r.listed || liveShowAll), oddsTyped(prefs));
const liveAll = () => trackedAll(liveCandidates());

// "Listed 2h 40m · until 35 min before the start"
function listingHtml(r) {
  if (!r.listing) return '';
  if (!r.listing.ever) return '<div class="text-[11px] text-red-300/80">Not listed under your filters before kickoff</div>';
  const before = Date.parse(r.kickoff) / 1000 - r.listing.lastEnd;
  const until = before <= 90 ? 'up to the start' : `until ${spanText(before)} before the start`;
  return `<div class="text-[11px] text-gray-500" title="How long the list showed it under your filters before kickoff, all told">Listed ${spanText(r.listing.secs)} · ${until}</div>`;
}

// Finished: the game is over but the bet hasn't settled (its result provisional)
const isFinished = r => r.game?.state === 'final';
const LIVE_SORT_LABELS = { ...SORT_LABELS, result: 'result', ev: 'live EV', chance: 'chance' };
// Result order: won first, lost last, the undecided by how they stand
const RESULT_RANK = Object.fromEntries(['won', 'half_won', 'winning', 'half_winning', 'needs', 'level', 'push', 'snaps',
  'pending', 'unknown', 'void', 'half_losing', 'losing', 'half_lost', 'lost'].map((st, i) => [st, i]));
const resultRank = r => RESULT_RANK[r.live.status] ?? RESULT_RANK.unknown;

// The live rows in the view's tab under the filters, before Finished
function liveInTab() {
  if (!liveData) return [];
  const kinds = TABS.find(t => t.key === tab).kinds;
  return liveAll().filter(r => kinds.includes(r.market_kind));
}

// The live rows that pass the view's tab, filters and Finished, sorted
function liveRows() {
  const final = prefs.liveFinal;
  const rows = liveInTab().filter(r => final === 'any' || (final === 'only') === isFinished(r));
  const chanceOf = r => r.chance ?? r.live.p_win;
  const by = {
    best: (a, b) => desc(a.bestEdge, b.bestEdge) || b.avgEdge - a.avgEdge,
    edge: (a, b) => b.avgEdge - a.avgEdge,
    time: (a, b) => byTime(a, b) || gameKey(a).localeCompare(gameKey(b)) || b.avgEdge - a.avgEdge,
    result: (a, b) => resultRank(a) - resultRank(b) || desc(chanceOf(a), chanceOf(b)) || desc(a.ev, b.ev),
    ev: (a, b) => desc(a.ev, b.ev) || b.avgEdge - a.avgEdge,
    chance: (a, b) => desc(chanceOf(a), chanceOf(b)) || desc(a.ev, b.ev),
  };
  return rows.sort(by[prefs.liveSort] || by.best);
}

// Where a tracked pick's game is: its start before it, else the feed's label
// ("2nd 12:40", "Final"), a settled one's with the day it was played
function gameState(r) {
  const g = r.game;
  if (g.state === 'pre') return kickoffText(r.kickoff);
  if (r.result == null) return g.label;
  const d = new Date(r.kickoff);
  return isNaN(d) ? g.label : `${g.label} · ${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}`;
}

function liveGameCell(r) {
  const g = r.game;
  const dot = g.state === 'live' && g.live
    ? '<span class="inline-block w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse mr-1 align-middle" aria-hidden="true"></span>' : '';
  const score = g.home != null ? `<span class="font-semibold tabular-nums text-gray-200">${g.home}–${g.away}</span> ` : '';
  return `<td class="hidden sm:table-cell px-2 py-2">
    <a href="${builderUrl(r)}" title="Open this game in the Multi Builder"
       class="block font-semibold text-gray-100 hover:underline decoration-gray-500 underline-offset-2">${esc(r.home_team)} <span class="text-gray-500 font-normal">v</span> ${esc(r.away_team)}</a>
    <div class="text-[11px] text-gray-500 whitespace-nowrap">${sportTag(r.sport)} · ${dot}${score}${esc(gameState(r))}</div>
  </td>`;
}

function liveSelectionCell(r) {
  const [badge, cls] = LIVE_STATUS[r.live.status] || LIVE_STATUS.unknown;
  const team = hasStats(r) ? teamOf(r) : null;
  const name = esc(selectionText(r));
  const g = r.game;
  return `<td class="px-2 py-2">
    <div class="font-semibold text-gray-100">${hasStats(r)
      ? `<button type="button" class="text-left font-semibold group-hover:underline decoration-gray-500 decoration-dotted underline-offset-2" title="Show player stats">${name}</button>`
      : name}${team ? ` <span class="ml-1 text-xs font-medium text-gray-400 whitespace-nowrap">${esc(team)}</span>` : ''}</div>
    <div class="text-[11px] text-gray-500">${esc(r.market_name)}</div>
    ${listingHtml(r)}
    ${gameLine(r, `${g.home != null ? `<span class="font-semibold tabular-nums text-gray-300">${g.home}–${g.away}</span> ` : ''}${esc(gameState(r))}`)}
    ${booksHtml('Best at', liveBooks(r), 'The bookies that had the best price at a check before kickoff')}
    <div class="mt-1 flex items-center gap-1.5 text-[11px] leading-none">
      <span class="px-1.5 py-0.5 rounded border font-semibold whitespace-nowrap ${cls}">${badge}</span>
      ${r.live.detail ? `<span class="text-gray-400">${esc(r.live.detail)}</span>` : ''}${pickOutlierHtml(r, pickView(r))}
    </div>
  </td>`;
}

// Under a live main line's Close: the line the market closed at when it moved
// off the pick's, and the closing price at the pick's own line
function liveLineNote(r) {
  if (r.close_line == null || r.close_line === r.line) return '';
  const lc = lineMoved(r) ? closeAt(r, prefs.basis).back : null;
  const title = `The bookies closed this market at ${lineText(r, r.close_line)}, ${ptsText(r, r.line_pts)} this pick's way. `
    + 'Close above is the last price at its own line, before the line moved.'
    + (lc ? ` At its ${lineText(r, r.line)}, the close was worth about ${odds(lc)}: closing-line value is judged against that.` : '');
  return `<div class="text-[10px] leading-snug text-gray-500" title="${esc(title)}">line ${lineText(r, r.close_line)}
    <span class="${signCls(r.line_pts)}">(${ptsText(r, r.line_pts)})</span>${lc ? ` ≈${odds(lc)}` : ''}</div>`;
}

// A tracked pick's Odds cell: the price chosen in Odds at, then each stage's
// stacked, the chosen one highlighted (Live and Recent)
function trackedOddsCell(r) {
  const at = (key, label) => `<div class="text-[11px] leading-snug ${key === basis() ? 'font-semibold text-amber-400' : 'text-gray-400'}">${label} ${odds(r.prices[key])}</div>`;
  return `<td class="px-2 py-2 text-right tabular-nums whitespace-nowrap">
        <div class="font-bold text-amber-400">${odds(r.back)}</div>
        ${at('avg', 'Avg')}${at('open', 'Open')}${at('best', 'Best')}${at('close', 'Close')}${liveLineNote(r)}
      </td>`;
}

// Its Edge cell: the model's at kickoff, at the median and the best bookie's
// price of the stage chosen, and the calibrated one
function trackedEdgeCell(r) {
  return `<td class="hidden sm:table-cell px-2 py-2 text-right tabular-nums whitespace-nowrap">
        <div class="font-semibold ${signCls(r.avgEdge)}" title="At the average (median) price">${signedPct(r.avgEdge)}</div>
        <div class="text-[11px] leading-snug" title="At the best bookie's price"><span class="text-gray-500">best</span> <span class="${signCls(r.bestEdge)}">${signedPct(r.bestEdge)}</span></div>
        ${calLine({ ...r, median: r.avgBack })}
      </td>`;
}

function liveRow(r, i) {
  const ch = r.chance ?? r.live.p_win, m = judging() && r.cal ? r.cal.p : r.model_prob;
  const move = ch == null || m == null || LOCKED.has(r.live.status) || Math.abs(ch - m) < 0.005 ? ''
    : ch > m ? '<span class="text-green-400 text-[10px] mr-0.5">▲</span>' : '<span class="text-red-400 text-[10px] mr-0.5">▼</span>';
  const chTitle = ch == null ? 'No estimate' : `Chance it wins from here; ${pct(m)} at kickoff`
    + (r.live.p_push > 0.001 ? `, ${pct(r.live.p_push)} it pushes` : '');
  return `
    <tr class="group border-t border-gray-700/60 hover:bg-gray-700/20 align-top${canOpen(r) ? ' cursor-pointer' : ''}"${canOpen(r) ? ` data-row="${i}"` : ''}>
      ${liveGameCell(r)}${liveSelectionCell(r)}${trackedOddsCell(r)}${trackedEdgeCell(r)}
      <td class="px-2 py-2 text-right tabular-nums text-gray-100 whitespace-nowrap" title="${esc(chTitle)}">${move}${pct(ch, 0)}</td>
      <td class="px-2 py-2 text-right tabular-nums font-bold ${signCls(r.ev)}">${signedPct(r.ev)}</td>
    </tr>`;
}

const units = x => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(2)}u`;

function liveAgo() {
  if (!liveLoadedAt) return '';
  const s = Math.round((Date.now() - liveLoadedAt) / 1000);
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
}

// Projected ROI over the bets on show (voids and bets with no estimate left
// out), 1 unit each at the odds chosen: the expected return from here, what
// is locked in already, and what the model expected at kickoff.
function renderLiveSummary(rows) {
  const counted = rows.filter(r => r.ev != null && r.live.status !== 'void');
  const n = counted.length;
  if (!n) { $('live-summary').innerHTML = ''; return; }
  const sum = f => counted.reduce((a, r) => a + f(r), 0);
  const exp = sum(r => r.ev), sd = Math.sqrt(sum(r => r.sd * r.sd));
  const pre = sum(r => r.edge) / n;
  const locked = counted.filter(r => LOCKED.has(r.live.status));
  const has = st => counted.filter(r => st.includes(r.live.status)).length;
  const tally = [
    [has(['won', 'half_won']), 'won', 'text-green-400'], [has(['lost', 'half_lost']), 'lost', 'text-red-400'],
    [has(['winning', 'half_winning']), 'winning', 'text-green-400/80'], [has(['losing', 'half_losing']), 'losing', 'text-red-400/80'],
    [has(['needs']), 'need more', 'text-amber-300'], [has(['level', 'push']), 'level', 'text-gray-300'],
    [has(['pending']), 'not started', 'text-gray-400'],
  ].filter(([k]) => k).map(([k, label, cls]) => `<span class="${cls}">${k} ${label}</span>`).join(' · ');
  $('live-summary').innerHTML = `
    <div class="rounded-lg border border-gray-700 bg-gray-900/60 p-3 flex flex-wrap items-end gap-x-6 gap-y-2">
      <div title="Mean expected return per unit from here, over the bets below">
        <div class="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">Projected ROI</div>
        <div class="text-2xl font-bold tabular-nums ${signCls(exp)}">${signedPct(exp / n)}</div>
      </div>
      <div title="Expected profit from here in units (1 unit a bet), ± one standard deviation of how it could land">
        <div class="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">Expected</div>
        <div class="text-lg font-semibold tabular-nums text-gray-100">${units(exp)} <span class="text-xs font-normal text-gray-500">± ${sd.toFixed(1)}u</span></div>
      </div>
      <div title="Profit already decided: bets won or lost, whatever happens next (results are provisional until they settle)">
        <div class="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">Locked</div>
        <div class="text-lg font-semibold tabular-nums ${signCls(locked.length ? sum(r => LOCKED.has(r.live.status) ? r.ev : 0) : 0)}">${
          locked.length ? units(sum(r => LOCKED.has(r.live.status) ? r.ev : 0)) : '–'}</div>
      </div>
      <div title="The model's expected ROI on the same bets at kickoff, at the same odds">
        <div class="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">At kickoff</div>
        <div class="text-lg font-semibold tabular-nums ${signCls(pre)}">${signedPct(pre)}</div>
      </div>
      <div class="flex-1 min-w-[12rem] text-right text-[11px] text-gray-500">
        <div>${n} bet${n === 1 ? '' : 's'}, 1 unit each at ${LIVE_STAGE_LABELS[basis()]} odds${bookBasis() ? ' (best bookie)' : ' (median)'}</div>
        <div class="mt-0.5">${tally}</div>
        <div class="mt-0.5" id="live-updated">Updated ${liveAgo()}</div>
      </div>
    </div>`;
}

// The tracked picks hidden for never having been listed under the filters:
// in play (Live), or settled in the period (Recent); cands from trackedCandidates
function renderUnlisted(el, cands, where) {
  const kinds = TABS.find(t => t.key === tab).kinds;
  const n = cands.filter(r => !r.listed && kinds.includes(r.market_kind)).length;
  el.classList.toggle('hidden', !n);
  el.innerHTML = !n ? '' : `${liveShowAll ? `Showing ${n} tracked bet${n === 1 ? '' : 's'} the list never showed under your filters.`
    : `${n} more tracked bet${n === 1 ? '' : 's'} ${where} the list never showed under your filters.`}
    <button type="button" data-live-all class="ml-1 text-gray-300 underline decoration-dotted hover:text-white">${liveShowAll ? 'Hide them' : 'Show them'}</button>`;
}
const renderLiveUnlisted = () => renderUnlisted($('live-unlisted'), liveCandidates(), 'in play');

function renderLive() {
  const body = $('live-body');
  const rows = liveRows();
  liveShown = rows;
  renderLiveUnlisted();
  let summary = '';
  if (!liveData) {
    $('live-summary').innerHTML = '';
    body.innerHTML = liveFailed
      ? '<tr><td colspan="6" class="px-2 py-8 text-center text-sm text-gray-500">Could not load the live bets. Trying again shortly.</td></tr>'
      : Array.from({ length: 4 }, () => '<tr><td colspan="6" class="px-2 py-2"><span class="bsm-skeleton h-8 w-full block"></span></td></tr>').join('');
  } else if (!rows.length) {
    $('live-summary').innerHTML = '';
    body.innerHTML = `<tr><td colspan="6" class="px-2 py-8 text-center text-sm text-gray-500">${
      !liveData.rows.length ? 'Nothing in play right now.'
      : prefs.liveFinal === 'only' ? 'No finished bets awaiting settlement match these filters.'
      : 'No bets in play match these filters.'}</td></tr>`;
  } else {
    loadLogs(rows);
    renderLiveSummary(rows);
    body.innerHTML = rows.map(liveRow).join('');
    const finished = rows.filter(isFinished).length;
    const hidden = prefs.liveFinal === 'hide' ? liveInTab().filter(isFinished).length : 0;
    summary = `${rows.length} bet${rows.length === 1 ? '' : 's'} ${prefs.liveFinal === 'only' ? 'finished, awaiting settlement' : 'in play'}`
      + (prefs.liveFinal === 'any' && finished ? ` (${finished} finished, awaiting settlement)` : '')
      + (hidden ? ` · ${hidden} finished hidden` : '')
      + ` · sorted by ${LIVE_SORT_LABELS[prefs.liveSort] || 'best edge'}`;
  }
  $('status').textContent = summary;
  $('method-note').textContent = 'Every bet the list showed under your filters at some check before kickoff (Show them for the other '
    + 'tracked ones), from the start of its game until it settles, with how long it was listed and every bookie that had the best '
    + 'price while it was (each at the highest price it was best at, the highest first). Scores: NHL from the NHL\'s live feed, NFL from ESPN\'s; NRL only once our own results are in. Scorers and overs are '
    + 'marked won the moment they land; anything else at full time shows its result as provisional until it settles (usually within '
    + 'the hour; NFL scorers can wait on snap counts). Chance: from the current score and the time left on the pre-game model (the sim\'s '
    + 'score spread shrunk to the time left; scorers from the chance the model gave them), so at kickoff it is the model\'s own. '
    + 'Live EV: the expected return per unit from here at the odds chosen, after commission; locked bets show what they returned. '
    + 'Odds at Avg (the default): the average price over the time the bet showed value before kickoff, weighted by time, at the price '
    + 'chosen in Filters (the best bookie\'s by default): what taking it whenever it was listed got on average. Filters and the Odds range '
    + 'read the median price at the odds chosen, as for upcoming bets. A player not in the line-up (NHL) or listed inactive (NFL) shows as void. '
    + 'NHL totals are settled by each bookie\'s rule: Unibet and TABtouch\'s main totals on 60 minutes, the rest on the final score '
    + '(overtime and the shootout\'s +1 in). An NFL player bet waits, after full time, for the snap counts to show he took the field '
    + '(any snap: a loss if he didn\'t score) or didn\'t (void), unless he touched the ball.';
}

function scheduleLive() {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(loadLive, view === 'live' && !document.hidden ? LIVE_MS : LIVE_IDLE_MS);
}

async function loadLive(pre) {
  clearTimeout(liveTimer);
  try {
    const data = await fetched(pre, 'best_bets/live');
    if (!data) return;   // signed out / restricted: the gate card is up
    liveData = data;
    liveFailed = false;
    liveLoadedAt = Date.now();
  } catch {
    liveFailed = true;
  }
  renderViewSwitch();
  if (view === 'live') {
    renderSportPills();
    renderLive();
  }
  scheduleLive();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && view === 'live' && Date.now() - liveLoadedAt > LIVE_MS) loadLive();
});
setInterval(() => { const el = $('live-updated'); if (el) el.textContent = `Updated ${liveAgo()}`; }, 5000);

// --- recent -----------------------------------------------------------------
// /api/best_bets/recent: the tracked bets Live showed, once settled, from
// games in the last week, in Live's shape (live.p_win = win_frac etc.), so
// liveBetAt's "expected return from here" is what each one returned. Judged
// as Live judges them (listed under the filters before kickoff, the price at
// Odds at). Loaded when the view opens, again every RECENT_MS while it is up.
// The days before (to 30) come from /api/best_bets/recent_archive, fetched
// in the background once Recent is in (below), and are shown as each
// market's totals.

const RECENT_MS = 120_000;
let recentData = null;     // /api/best_bets/recent (null until loaded)
let recentFailed = false;
let recentLoadedAt = 0;
let recentTimer = 0;
let recentShown = [];      // the rows on show, in order (data-row indexes it)

// Each period runs from local midnight `days - 1` days ago, by when the game
// started, to now, less its last `skip` days (Yesterday: all but today).
// /recent covers a week (8 days, for time zones); archive: the period needs
// the archive's older days too, and shows each market's totals, not the bets.
const RECENT_PERIODS = [
  { key: 'today', label: 'Today', days: 1 },
  { key: '1d', label: 'Yesterday', days: 2, skip: 1 },
  { key: '3d', label: 'Last 3 days', days: 3 },
  { key: '7d', label: 'Last week', days: 7 },
  { key: '30d', label: 'Last 30 days', days: 30, archive: true },
];
const RECENT_DAYS = Math.max(...RECENT_PERIODS.map(p => p.days));
const RECENT_SORTS = ['time', 'best', 'edge', 'result', 'return'];
const RECENT_SORT_LABELS = { ...SORT_LABELS, time: 'newest first', result: 'result', return: 'return' };
// The period and sort chosen, kept in this browser
const RECENT_KEY = 'bsm_bb_recent';
const recentPrefs = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(RECENT_KEY)) || {}; } catch { /* storage unavailable */ }
  return { period: RECENT_PERIODS.some(p => p.key === saved.period) ? saved.period : 'today',
           sort: RECENT_SORTS.includes(saved.sort) ? saved.sort : 'time' };
})();
function saveRecentPrefs() {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(recentPrefs)); } catch { /* storage unavailable */ }
}

function periodStart(days) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  return d.getTime();
}
// Whether a row's game started in period p (a period, or a number of days up
// to now), as a test with the bounds worked out once: it runs over 30 days' rows
function inPeriodOf(p) {
  const { days, skip = 0 } = typeof p === 'number' ? { days: p } : p;
  const lo = periodStart(days), hi = skip ? periodStart(skip) : Infinity;
  return r => { const t = Date.parse(r.kickoff); return t >= lo && t < hi; };
}
const inPeriod = (r, p) => inPeriodOf(p)(r);
const periodOf = key => RECENT_PERIODS.find(p => p.key === key) || RECENT_PERIODS[0];
// An archive period's numbers wait for the archive (until then they would be
// a week's)
const periodReady = p => !p.archive || !!archiveData;

// --- Recent's older days --------------------------------------------------------
// /api/best_bets/recent_archive: the settled picks from games 31 to 7 days ago
// (UTC midnights), columnar, without what only a bet's own row shows. It
// changes about once a day, so it is asked for at most every ARCHIVE_MS, and
// the browser's copy comes back with a 304; an unchanged ETag isn't parsed
// again (~15 MB of JSON). Where it overlaps /recent, /recent's row is kept.
const ARCHIVE_MS = 60 * 60_000;
const ARCHIVE_GAME = Object.freeze({ state: 'final', label: 'Final', home: null, away: null, live: false });
let archiveData = null;      // { rows } decoded (null until in)
let archiveTag = null;
let archiveFailed = false;
let archiveAskedAt = 0;
let archiveLoading = false;

function decodeArchive({ fields, rows }) {
  return { rows: rows.map(a => {
    const r = { game: ARCHIVE_GAME };
    for (let i = 0; i < fields.length; i++) r[fields[i]] = a[i];
    return r;
  }) };
}

async function loadArchive() {
  if (archiveLoading) return;
  archiveLoading = true;
  archiveAskedAt = Date.now();
  try {
    const session = await getSession();
    if (!session) return;   // Recent's own load shows the sign-in card
    const res = await fetch(`${BACKEND}/best_bets/recent_archive`, { headers: { Authorization: `Bearer ${session.access_token}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const tag = res.headers.get('ETag');
    if (archiveData && tag && tag === archiveTag) {
      res.body?.cancel();
    } else {
      archiveData = decodeArchive(await res.json());
      archiveTag = tag;
      mergedRecent = null;
    }
    archiveFailed = false;
  } catch {
    archiveFailed = true;
    archiveAskedAt = 0;      // asked again with Recent's next load
  } finally {
    archiveLoading = false;
  }
  if (view === 'recent') renderRecent();
}

// /recent's rows, then the archive's that /recent doesn't have (kept while
// neither changes: the candidates' cache goes by row)
let mergedRecent = null;
const pickKey = r => `${r.market_id}|${r.selection_id}|${r.line ?? ''}`;
function recentAllData() {
  if (!recentData || !archiveData) return recentData;
  if (mergedRecent?.hot !== recentData || mergedRecent?.old !== archiveData) {
    const hot = new Set(recentData.rows.map(pickKey));
    mergedRecent = { hot: recentData, old: archiveData,
                     data: { rows: [...recentData.rows, ...archiveData.rows.filter(r => !hot.has(pickKey(r)))] } };
  }
  return mergedRecent.data;
}

const recentCandidates = () => trackedCandidates(recentAllData());

// The settled rows in the view's tab under the filters, over the longest period
function recentInTab() {
  const kinds = TABS.find(t => t.key === tab).kinds;
  const within = inPeriodOf(RECENT_DAYS);
  return trackedAll(recentCandidates()).filter(r => kinds.includes(r.market_kind) && within(r));
}

// The rows of the period chosen, sorted
function recentRows(inTab = recentInTab()) {
  const p = periodOf(recentPrefs.period);
  const rows = inTab.filter(inPeriodOf(p));
  const by = {
    time: (a, b) => byTime(b, a) || gameKey(a).localeCompare(gameKey(b)) || b.avgEdge - a.avgEdge,
    best: (a, b) => desc(a.bestEdge, b.bestEdge) || b.avgEdge - a.avgEdge,
    edge: (a, b) => b.avgEdge - a.avgEdge,
    result: (a, b) => resultRank(a) - resultRank(b) || desc(a.ev, b.ev),
    return: (a, b) => desc(a.ev, b.ev) || b.avgEdge - a.avgEdge,
  };
  return rows.sort(by[recentPrefs.sort] || by.time);
}

// Settled bets summed, 1 unit each at the odds chosen: what they returned
// (actual), what the model expected at kickoff (expected; cal: the calibrated
// chance's, where every bet has one) and the spread of the return the model
// expected (sd)
function sums(bets) {
  const sum = f => bets.reduce((a, r) => a + f(r), 0);
  const variance = r => {
    const m = r.model_prob, net = (r.back - 1) * (1 - r.commission);
    return Math.max(0, m * net * net + (1 - m) - r.edge * r.edge);
  };
  const n = bets.length;
  return { n, wins: sum(r => r.live.p_win), actual: sum(r => r.ev), expected: sum(r => r.edge),
           sd: Math.sqrt(sum(variance)), cal: n && bets.every(r => r.cal) ? sum(r => r.cal.bookEdge) : null };
}
// Voids and bets with no model chance left out. out: the outlier prices among
// them that never had an edge at the median price (no value window: listed by
// the Filters' outlier rules alone); value: the rest
const outlierOnly = r => r.avg_back == null;
function recentStats(rows) {
  const counted = rows.filter(r => r.ev != null && r.edge != null && r.live.status !== 'void');
  return { ...sums(counted), voids: rows.filter(r => r.live.status === 'void').length,
           out: sums(counted.filter(outlierOnly)), value: sums(counted.filter(r => !outlierOnly(r))) };
}

// "Today", "Yesterday", else the weekday and date
function pastDayLabel(key) {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const ago = Math.round((periodStart(1) - date) / 86400000);
  if (ago === 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  return date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
}

// One period's tile: the ROI it returned, what the model expected, the bets.
// st null: an archive period whose older days aren't in (yet)
function periodTile(p, st) {
  const on = p.key === recentPrefs.period;
  const frame = `min-w-0 text-left rounded-lg border p-2.5 transition-colors ${on ? 'border-amber-400 bg-amber-400/5' : 'border-gray-700 bg-gray-900/60 hover:border-gray-500'}`;
  const head = `<div class="text-[10px] uppercase tracking-wider font-semibold ${on ? 'text-amber-400' : 'text-gray-500'}">${p.label}</div>`;
  if (!st) {
    return `<button type="button" data-period="${p.key}" aria-pressed="${on}" class="${frame}"
        title="${archiveFailed ? `${p.label}: the older days couldn't be loaded. Trying again shortly.` : `${p.label}: loading the older days`}">${head}
        ${archiveFailed ? '<div class="text-xl font-bold text-gray-600">–</div><div class="text-[11px] text-gray-500 leading-snug">couldn\'t load</div>'
          : '<span class="bsm-skeleton h-6 w-16 block mt-1"></span><span class="bsm-skeleton h-3 w-20 block mt-1.5"></span>'}</button>`;
  }
  const title = st.n ? `${p.label}: ${st.n} settled bet${st.n === 1 ? '' : 's'}, ${wonCount(st.wins)} won. `
    + `Returned ${signedPct(st.actual / st.n)} (${units(st.actual)}); the model expected ${signedPct(st.expected / st.n)} (${units(st.expected)}) at kickoff.`
    : `${p.label}: no settled bets at these filters`;
  return `<button type="button" data-period="${p.key}" aria-pressed="${on}" title="${esc(title)}" class="${frame}">
      ${head}
      <div class="text-xl font-bold tabular-nums ${st.n ? signCls(st.actual) : 'text-gray-600'}">${st.n ? signedPct(st.actual / st.n) : '–'}</div>
      <div class="text-[11px] tabular-nums text-gray-400 leading-snug">${st.n ? `expected <span class="${signCls(st.expected)}">${signedPct(st.expected / st.n)}</span>` : 'no bets'}</div>
      <div class="text-[11px] tabular-nums text-gray-500 leading-snug">${st.n ? `${st.n} bet${st.n === 1 ? '' : 's'} · <span class="${signCls(st.actual)}">${units(st.actual)}</span>` : '&nbsp;'}</div>
    </button>`;
}

function renderRecentSummary(inTab, rows) {
  const p = periodOf(recentPrefs.period);
  const st = recentStats(periodReady(p) ? rows : []);
  const tiles = RECENT_PERIODS.map(q => periodTile(q, periodReady(q) ? recentStats(inTab.filter(inPeriodOf(q))) : null)).join('');
  const has = sts => rows.filter(r => sts.includes(r.live.status)).length;
  const tally = [
    [has(['won', 'half_won']), 'won', 'text-green-400'], [has(['lost', 'half_lost']), 'lost', 'text-red-400'],
    [has(['push']), 'push', 'text-gray-300'], [st.voids, 'void', 'text-gray-400'],
  ].filter(([k]) => k).map(([k, label, cls]) => `<span class="${cls}">${k} ${label}</span>`).join(' · ');
  // How far the result is from what the model expected, in its own spread
  const z = st.n && st.sd > 0 ? (st.actual - st.expected) / st.sd : null;
  const luck = z == null ? '' : ` <span class="text-gray-500" title="How far the profit is from the model's expectation, in standard deviations of how it could land: within ±1 is ordinary luck, past ±2 unusual">(${z >= 0 ? '+' : '−'}${Math.abs(z).toFixed(1)} SD)</span>`;
  // Today's bets still in play under the same filters
  const kinds = TABS.find(t => t.key === tab).kinds;
  const playing = p.key === 'today' && liveData ? liveAll().filter(r => kinds.includes(r.market_kind) && inPeriod(r, 1)).length : 0;
  $('recent-summary').innerHTML = `
    <div class="grid grid-cols-3 sm:grid-cols-5 gap-2">${tiles}</div>
    ${st.n ? `<div class="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[11px] text-gray-500 tabular-nums">
      <div title="Profit in units (1 unit a bet) against what the model expected at kickoff, ± one standard deviation of how it could land">
        Got <span class="font-semibold ${signCls(st.actual)}">${units(st.actual)}</span>, expected
        <span class="font-semibold ${signCls(st.expected)}">${units(st.expected)}</span> ± ${st.sd.toFixed(1)}u${luck}${st.cal == null ? ''
        : ` · calibrated <span class="font-semibold ${signCls(st.cal)}" title="What the calibrated chance expected of the same bets (the model blended with the bookies' by how far settled bets have trusted it): ${signedPct(st.cal / st.n)} ROI">${units(st.cal)}</span>`}</div>
      <div>${tally}${playing ? ` · <button type="button" data-view="live" class="text-gray-300 underline decoration-dotted hover:text-white">${playing} more in play</button>` : ''}</div>
    </div>${st.out.n && st.value.n ? `
    <div class="mt-1 text-[11px] text-gray-500 tabular-nums" title="Value bets: an edge at the median price at some check before kickoff. Outlier prices: one bookie well above the rest, listed by your Filters' outlier rules (such prices have paid before) without ever having an edge at the median price. The model's expectation for them is at the outlier price, and can be below zero.">
      Value bets ${st.value.n}: got <span class="font-semibold ${signCls(st.value.actual)}">${signedPct(st.value.actual / st.value.n)}</span>,
      expected <span class="${signCls(st.value.expected)}">${signedPct(st.value.expected / st.value.n)}</span>
      · ⚡ outlier prices only ${st.out.n}: got <span class="font-semibold ${signCls(st.out.actual)}">${signedPct(st.out.actual / st.out.n)}</span>,
      expected <span class="${signCls(st.out.expected)}">${signedPct(st.out.expected / st.out.n)}</span></div>` : ''}` : ''}`;
}

// A settled pick: Live's cells, then its chance at kickoff and what it returned
function recentRow(r, i) {
  const m = judging() && r.cal ? r.cal.p : r.model_prob;
  const voided = r.live.status === 'void';
  const retTitle = voided ? 'Void: the stake back' : `${units(r.ev)} per unit staked at ${odds(r.back)}, after commission`
    + (r.edge == null ? '' : `; the model expected ${signedPct(r.edge)} at kickoff`);
  return `
    <tr class="group border-t border-gray-700/60 hover:bg-gray-700/20 align-top${canOpen(r) ? ' cursor-pointer' : ''}"${canOpen(r) ? ` data-row="${i}"` : ''}>
      ${liveGameCell(r)}${liveSelectionCell(r)}${trackedOddsCell(r)}${trackedEdgeCell(r)}
      <td class="px-2 py-2 text-right tabular-nums text-gray-300 whitespace-nowrap" title="${judging() && r.cal
        ? `The calibrated chance at kickoff; the model's was ${pct(r.model_prob)}` : "The model's chance at kickoff"}">${pct(m, 0)}</td>
      <td class="px-2 py-2 text-right tabular-nums font-bold ${voided ? 'text-gray-500' : signCls(r.ev)}" title="${esc(retTitle)}">${voided ? '–' : units(r.ev)}</td>
    </tr>`;
}

// A day's line above its bets, sorted newest first over more than one day
function dayHeadRow(key, rows) {
  const st = recentStats(rows);
  return `<tr class="border-t border-gray-600"><td colspan="6" class="px-2 pt-3 pb-1 text-[11px] tabular-nums text-gray-400">
    <span class="font-semibold text-gray-200">${esc(pastDayLabel(key))}</span>${st.n ? ` · ${st.n} bet${st.n === 1 ? '' : 's'}, ${wonCount(st.wins)} won
    · <span class="font-semibold ${signCls(st.actual)}">${signedPct(st.actual / st.n)}</span>
    <span class="text-gray-500">(${units(st.actual)}, expected ${signedPct(st.expected / st.n)})</span>` : ''}</td></tr>`;
}

// Last 30 days: each market's totals, most bets first - too many bets to
// list, and the totals are what tells how each market's filters are doing.
// ± SD: how far the profit is from the model's expectation, in its spread.
function recentMarketsHtml(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = marketOf(r);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  const lines = [...by].map(([k, rs]) => ({ k, st: recentStats(rs) })).filter(x => x.st.n)
    .sort((a, b) => b.st.n - a.st.n || marketTitle(a.k).localeCompare(marketTitle(b.k)));
  if (!lines.length) return '<p class="px-2 py-8 text-center text-sm text-gray-500">No settled bets in the last 30 days match these filters.</p>';
  const th = (label, title, cls = 'text-right') => `<th class="px-2 py-2 ${cls} font-semibold"${title ? ` title="${esc(title)}"` : ''}>${label}</th>`;
  const zText = st => {
    const z = st.sd > 0 ? (st.actual - st.expected) / st.sd : null;
    return z == null ? '–' : `${z >= 0 ? '+' : '−'}${Math.abs(z).toFixed(1)}`;
  };
  return `<table class="w-full text-sm">
    <thead><tr class="text-xs text-gray-500 uppercase tracking-wider">
      ${th('Market', '', 'text-left')}${th('Bets', 'Settled bets, voids left out')}${th('Won', 'A half-win counts as half')}
      ${th('ROI', 'What they returned per unit staked, at the odds chosen (Odds at), after commission')}
      ${th('Expected', "The model's edge at kickoff at the same odds: the ROI it expected", 'hidden sm:table-cell text-right')}
      ${th('Profit', 'Units, 1 a bet', 'hidden sm:table-cell text-right')}
      ${th('SD', "How far the profit is from the model's expectation, in standard deviations of how it could land: within ±1 is ordinary luck, past ±2 unusual")}
    </tr></thead>
    <tbody>${lines.map(({ k, st }) => `
      <tr class="border-t border-gray-700/60 tabular-nums">
        <td class="px-2 py-2 text-gray-100 font-semibold">${esc(marketTitle(k))}</td>
        <td class="px-2 py-2 text-right text-gray-300">${st.n}</td>
        <td class="px-2 py-2 text-right text-gray-300">${wonCount(st.wins)}</td>
        <td class="px-2 py-2 text-right font-bold ${signCls(st.actual)}">${signedPct(st.actual / st.n)}</td>
        <td class="hidden sm:table-cell px-2 py-2 text-right ${signCls(st.expected)}">${signedPct(st.expected / st.n)}</td>
        <td class="hidden sm:table-cell px-2 py-2 text-right ${signCls(st.actual)}">${units(st.actual)}</td>
        <td class="px-2 py-2 text-right text-gray-400">${zText(st)}</td>
      </tr>`).join('')}</tbody>
  </table>`;
}

function renderRecent() {
  const body = $('recent-body');
  const p = periodOf(recentPrefs.period);
  // Worked out once a draw: the candidates are cached, but onePerProp and the
  // period filters still run over every row
  const inTab = recentData ? recentInTab() : [];
  const rows = recentRows(inTab);
  const markets = !!p.archive;
  recentShown = markets ? [] : rows;
  $('recent-markets').classList.toggle('hidden', !markets);
  $('recent-list').classList.toggle('hidden', markets);
  $('recent-sort-wrap').classList.toggle('hidden', markets);
  renderUnlisted($('recent-unlisted'), periodReady(p) ? recentCandidates().filter(inPeriodOf(p)) : [], 'settled in this period');
  let summary = '';
  if (!recentData) {
    $('recent-summary').innerHTML = '';
    $('recent-markets').innerHTML = '';
    body.innerHTML = recentFailed
      ? '<tr><td colspan="6" class="px-2 py-8 text-center text-sm text-gray-500">Could not load the settled bets. Trying again shortly.</td></tr>'
      : Array.from({ length: 4 }, () => '<tr><td colspan="6" class="px-2 py-2"><span class="bsm-skeleton h-8 w-full block"></span></td></tr>').join('');
  } else if (markets) {
    renderRecentSummary(inTab, rows);
    if (!periodReady(p)) {
      $('recent-markets').innerHTML = archiveFailed
        ? '<p class="px-2 py-8 text-center text-sm text-gray-500">Could not load the older days. Trying again shortly.</p>'
        : Array.from({ length: 4 }, () => '<span class="bsm-skeleton h-8 w-full block mb-2"></span>').join('');
    } else {
      $('recent-markets').innerHTML = recentMarketsHtml(rows);
      const st = recentStats(rows);
      summary = `${st.n} bet${st.n === 1 ? '' : 's'} settled over the last 30 days · each market's totals, most bets first`;
    }
  } else {
    renderRecentSummary(inTab, rows);
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="6" class="px-2 py-8 text-center text-sm text-gray-500">${
        !recentData.rows.length ? 'Nothing settled in the last week.' : `No settled bets ${{ today: 'today', '1d': 'yesterday' }[recentPrefs.period] || 'in this period'} match these filters.`}</td></tr>`;
    } else {
      // Logs (a player's team, here) for the last week's games only: a request
      // a game, and 30 days is hundreds of them. Older rows go without a team
      loadLogs(rows.filter(inPeriodOf(7)));
      const days = recentPrefs.sort === 'time' ? [...new Set(rows.map(r => dayOf(r.kickoff)))] : [];
      body.innerHTML = days.length > 1
        ? days.map(k => dayHeadRow(k, rows.filter(r => dayOf(r.kickoff) === k))
            + rows.map((r, i) => (dayOf(r.kickoff) === k ? recentRow(r, i) : '')).join('')).join('')
        : rows.map(recentRow).join('');
      summary = `${rows.length} bet${rows.length === 1 ? '' : 's'} settled · sorted by ${RECENT_SORT_LABELS[recentPrefs.sort] || 'newest first'}`;
    }
  }
  $('status').textContent = summary;
  $('method-note').textContent = 'The bets Live showed, once settled: every tracked bet the list showed under your filters at some check '
    + 'before kickoff (Show them for the others), from games that started today, yesterday, or in the last 3 days, week or 30 days (from midnight, '
    + 'your time). 1 unit each at the odds chosen in Odds at (Avg, the default: the average price while the bet showed value before kickoff, '
    + 'weighted by time), at the price chosen in Filters (the best bookie\'s by default), after commission. Return: what the bet returned; '
    + 'expected: the model\'s edge at kickoff at the same odds, as Live\'s "At kickoff". Voided bets are left out of the ROI. A half-win counts '
    + 'as half. Settled from our own results data; a few bets a week can be settled again later (NFL snap counts), and move with it. '
    + 'Small samples swing a lot: ± is the spread the model expected. Last 30 days shows each market\'s totals rather than the bets; '
    + 'its older days load after the rest and are updated about once a day.';
}

function scheduleRecent() {
  clearTimeout(recentTimer);
  if (view === 'recent' && !document.hidden) recentTimer = setTimeout(loadRecent, RECENT_MS);
}

async function loadRecent(pre) {
  clearTimeout(recentTimer);
  try {
    const data = await fetched(pre, 'best_bets/recent');
    if (!data) return;   // signed out / restricted: the gate card is up
    recentData = data;
    recentFailed = false;
    recentLoadedAt = Date.now();
    // The older days, in the background (asked at most every ARCHIVE_MS)
    if (Date.now() - archiveAskedAt > ARCHIVE_MS) loadArchive();
  } catch {
    recentFailed = true;
  }
  if (view === 'recent') {
    renderSportPills();
    renderRecent();
  }
  scheduleRecent();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden || view !== 'recent') return;
  if (Date.now() - recentLoadedAt > RECENT_MS) loadRecent(); else scheduleRecent();
});

// --- track record -----------------------------------------------------------
// Settled picks for the current tab's markets, by the edge they were first
// flagged at: does a bigger model edge actually return more?

// Profit per unit staked at the given odds, after commission on winnings.
const profit = (p, o) => p.win_frac * (o - 1) * (1 - p.commission) - (1 - p.win_frac - p.push_frac);

function summarise(picks) {
  const live = picks.filter(p => p.result !== 'void');
  const n = live.length;
  const mean = f => n ? live.reduce((a, p) => a + f(p), 0) / n : null;
  // CLV only where there was a later price to close at (as the analysis page):
  // priced again at its line, or its line moved and the close at it is known
  const repriced = live.filter(p => p.clvClose != null);
  return {
    n,
    wins:     live.reduce((a, p) => a + p.win_frac, 0),   // a half-win counts as half
    roi:      mean(p => profit(p, p.takeAt)),
    roiAvg:   mean(p => profit(p, p.backAt)),
    roiBook:  mean(p => profit(p, p.bookAt)),
    roiBest:  mean(p => profit(p, p.takeBest)),
    roiClose: mean(p => profit(p, p.takeClose)),
    clv:      repriced.length ? repriced.reduce((a, p) => a + p.takeAt / p.clvClose - 1, 0) / repriced.length : null,
  };
}

// One band: label, a bar growing left (loss) or right (profit) from a centre
// zero line, then the ROI and how many of the bets behind it won.
function roiBar(label, st, scale, dim) {
  const width = st.n ? Math.min(50, Math.abs(st.roi) / scale * 50) : 0;
  const up = st.roi >= 0;
  const bar = st.n ? `<span class="absolute top-0.5 bottom-0.5 ${up ? 'bg-green-500 rounded-r' : 'bg-red-500 rounded-l'}"
      style="${up ? 'left' : 'right'}:50%; width:${width.toFixed(1)}%; min-width:2px"></span>` : '';
  const title = st.n ? `${label} edge: ${signedPct(st.roi)} ROI over ${st.n} settled bet${st.n === 1 ? '' : 's'}, ${wonCount(st.wins)} won` : `${label} edge: no settled bets yet`;
  return `<div class="flex items-center gap-2 text-xs ${dim ? 'opacity-40' : ''}" title="${esc(title)}">
    <span class="w-14 shrink-0 tabular-nums text-gray-400">${label}</span>
    <span class="relative flex-1 h-4">
      <span class="absolute inset-y-0 left-1/2 w-px bg-gray-600"></span>${bar}
    </span>
    <span class="w-14 shrink-0 text-right tabular-nums font-semibold text-gray-100">${st.n ? signedPct(st.roi, 0) : '–'}</span>
    <span class="w-12 shrink-0 text-right tabular-nums text-gray-500">${st.n ? `${wonCount(st.wins)}/${st.n}` : ''}</span>
  </div>`;
}

// A settled or live pick's predicted-close edge when it first showed value
// (first_* and first_hrs: the one moment of its value window whose time
// before kickoff is known), at the price it would have been taken at then
function firstClose(p) {
  if (!calib?.close || p.first_back == null || p.first_hrs == null) return null;
  return closeBet(calib, p, { modelProb: p.first_prob, median: p.first_back,
                              taken: (bookBasis() ? p.first_book_back : null) ?? p.first_back,
                              at: Date.parse(p.kickoff) / 1000 - p.first_hrs * 3600 });
}

// The track record counts the analysis page's bets as that page does by
// default, so the two agree under the same filters: the settled selections
// that showed value, at their average price then (`settled`, buildModel: no
// markets without real prices, one bet per market, chosen before any filter).
// The edge that judges them is the analysis page's too (judgeEdgeOf), kept
// while the rows, calibration, judge and basis stay the same.
let trackJudge = null;
function trackEdgeOf() {
  const fp = fprefs();
  if (!trackJudge || trackJudge.rows !== settledRows || trackJudge.calib !== calib
      || trackJudge.judge !== fp.judge || trackJudge.basis !== fp.basis) {
    trackJudge = { rows: settledRows, calib, judge: fp.judge, basis: fp.basis,
                   edgeOf: judgeEdgeOf(settledRows, fp, calib) ?? null };
  }
  return trackJudge.edgeOf;
}

// A settled bet (safe-stake.js toBet) as the track record reads it. takeAt:
// the price it is taken at (the best bookie's where recorded, or the median);
// backAt / edgeAt: the median's price and the edge that judges, what the
// filters and bands read; bookAt: the best bookie's; takeBest / takeClose: the
// peak while it showed value and the closing price, at the basis chosen.
// clvClose: the close its CLV is judged by (a moved main line's: the close at
// its own line; null without a real close). fallback: the best bookie's price
// was not recorded for it.
function trackBet(b, edgeOf) {
  const r = b.row;
  return { ...r, takeAt: b.taken, fallback: b.fallback, backAt: b.back,
           edgeAt: edgeOf ? edgeOf(r) : b.edge, bookAt: priceAt(r, stakeStage(), 'book').back,
           takeBest: priceAt(r, 'peak', prefs.basis).back, takeClose: priceAt(r, 'close', prefs.basis).back,
           clvClose: hasRealClose(r) ? closeAt(r, prefs.basis).back : null };
}

function renderTrackRecord() {
  renderSinceChange();
  const t = TABS.find(x => x.key === tab);
  const at = bookBasis() ? 'best bookie odds' : 'average odds';
  const oddsLabel = oddsText(oddsRangeOf(prefs));
  $('roi-scope').textContent = `${t.label}${sport === 'all' ? '' : ' · ' + SPORT_LABELS[sport]}${oddsLabel ? ` · ${oddsLabel}` : ''} · your filters · settled bets, one per market, 1 unit each at the ${at} averaged while they showed value`;
  if (settledRows) buildModel();   // `settled` follows the price basis
  if (!settled) {
    $('roi-headline').innerHTML = '';
    $('roi-bars').innerHTML = stakesFailed ? '' : Array.from({ length: 5 }, () => '<span class="bsm-skeleton h-4 w-full block"></span>').join('');
    $('roi-note').textContent = stakesFailed ? 'Could not load results. Try again in a moment.' : '';
    return;
  }
  // Each bet judged by its own market's filter at the median price
  const edgeOf = trackEdgeOf();
  const kept = settled.filter(b => t.kinds.includes(b.row.market_kind) && passes(b.row))
    .map(b => [b, trackBet(b, edgeOf)]).filter(([, p]) => passesMarket(fprefs(), marketOf(p), p.edgeAt, p.backAt));
  const picks = kept.map(([, p]) => p);
  // The outlier bets the Filters' outlier rules add (the same settled
  // selections, analysis page's outlierBets): edge or not, each at its
  // average best price while it showed as one; one a market, and none the
  // value bets above already count
  const counted = new Set(kept.map(([b]) => b.row));
  const outs = onePerMarketAfter(kept.map(([b]) => b),
    (prefs.outliers === 'off' || !settledRows ? [] : outlierBets(settledRows, fprefs(), fits)).filter(b => {
      const r = b.row;
      return r.result !== 'void' && t.kinds.includes(r.market_kind) && passes(r) && inRange(b.back, oddsRangeOf(prefs))
        && !counted.has(r);
    }));
  const outUnits = outs.reduce((a, b) => a + profit(b.row, b.taken), 0);
  const outWins = outs.reduce((a, b) => a + b.win, 0);
  const allUnits = picks.reduce((a, p) => a + profit(p, p.takeAt), 0) + outUnits, allN = picks.length + outs.length;
  const outLine = outs.length ? `
    <div class="mt-1.5 text-[11px] text-gray-400 tabular-nums" title="Outlier prices (one bookie well above the rest) your Filters' outlier rules list, with or without a model edge, that the bets above don't already count: 1 unit each at that bookie's price averaged while it showed as an outlier. With them: all of these bets together.">
      ⚡ Outliers add <span class="font-semibold ${signCls(outUnits)}">${signedPct(outUnits / outs.length)}</span> · ${outs.length} bet${outs.length === 1 ? '' : 's'}, ${wonCount(outWins)} won
      · with them <span class="font-semibold ${signCls(allUnits)}">${signedPct(allUnits / allN)}</span></div>` : '';
  const keys = modalKeys().filter(k => t.kinds.includes(k.split('|')[1].replace(':3', '')));
  const bands = edgeBands(picks, spanRange(fprefs(), keys), MIN_BAND_BETS, p => p.edgeAt).filter(b => b.picks.length)
    .map(b => ({ ...b, st: summarise(b.picks) }));
  const sel = summarise(picks);
  const fallbacks = picks.filter(p => p.fallback && p.result !== 'void').length;

  $('roi-headline').innerHTML = sel.n ? `
    <div class="flex items-baseline gap-2">
      <span class="text-2xl font-bold tabular-nums text-gray-100">${signedPct(sel.roi)}</span>
      <span class="text-xs font-semibold ${signCls(sel.roi)}">${sel.roi > 0 ? 'profit' : sel.roi < 0 ? 'loss' : ''}</span>
    </div>
    <div class="text-[11px] text-gray-500">ROI at your filters · ${sel.n} bet${sel.n === 1 ? '' : 's'}, ${wonCount(sel.wins)} won</div>
    <div class="mt-1.5 text-xs tabular-nums text-gray-300" title="The same bets, 1 unit each at their average price while they showed value, at the median across the bookies and at the best price any one bookie offered">
      Average odds <span class="font-semibold ${signCls(sel.roiAvg)}">${signedPct(sel.roiAvg)}</span> · Best bookie <span class="font-semibold ${signCls(sel.roiBook)}">${signedPct(sel.roiBook)}</span></div>
    <div class="mt-1.5 text-[11px] text-gray-400 tabular-nums" title="The same bets at the best odds seen while they showed value (an upper bound) and at the last odds before kickoff; CLV compares the average odds while they showed value with the closing odds, for bets priced more than once. A line or total whose line the bookies moved is judged against the closing odds at its own line. All at the ${at}.">
      peak ${signedPct(sel.roiBest)} · closing ${signedPct(sel.roiClose)} · CLV ${signedPct(sel.clv)}</div>${outLine}`
    : `<div class="text-xs text-gray-500">No settled bets at these filters yet.</div>${outLine}`;

  const scale = Math.max(0.1, ...bands.filter(b => b.st.n).map(b => Math.abs(b.st.roi)));
  $('roi-bars').innerHTML = `
    <div class="flex items-center gap-2 text-[10px] uppercase tracking-wider text-gray-500 font-semibold">
      <span class="w-14 shrink-0">Edge</span><span class="flex-1 text-center">loss · profit</span>
      <span class="w-14 shrink-0 text-right">ROI</span><span class="w-12 shrink-0 text-right" title="Bets won out of bets settled. A half-win counts as half.">Won</span>
    </div>` + bands.map(b => roiBar(b.label, b.st, scale, false)).join('');
  $('roi-note').textContent = (results ? `${results.pending.toLocaleString()} tracked bet${results.pending === 1 ? '' : 's'} awaiting a result. ` : '')
    + 'Counted as the analysis page counts them: one bet per market (the main line, the side the model liked best), '
    + 'so alternate lines and the other side of a result already counted are left out. '
    + `Each band is as narrow as it can be with ${MIN_BAND_BETS} settled bets in it, so there are more bands as results come in. `
    + (fallbacks ? `${fallbacks} of these bets had no best bookie price recorded and count at the average. ` : '')
    + 'Settled from our own results data; voided bets excluded. Small samples swing a lot.';
}

// --- Most profitable since it last changed ------------------------------------
// Each market's "Most profitable" rule rebuilt game day by game day from the
// settled bets (best-bets-optimise.js rulesOverTime): when the rule it gives
// now was set, and what the bets it has let through since have done - bets it
// wasn't fitted on. Read as Most profitable reads them (the Filters' price,
// odds range and judge), whatever rules the markets have in Filters now; the
// tab and sport choose the markets. Kept while what it reads stays the same.
let overTime = { rows: null, calib: null, key: null, report: null };
function rulesNow() {
  const edgeOf = settledRows && judgeEdgeOf(settledRows, prefs, calib);
  if (!settledRows || edgeOf === undefined) return null;   // judging by the calibration: until it is in
  const keys = modalKeys();
  const key = [prefs.basis, prefs.judge, prefs.odds.join('-'), keys.join(',')].join('|');
  if (overTime.rows !== settledRows || overTime.calib !== calib || overTime.key !== key) {
    overTime = { rows: settledRows, calib, key, report: rulesOverTime(settledRows, prefs, keys, edgeOf) };
  }
  return overTime.report;
}

// A game day ('YYYY-MM-DD', the kickoff's UTC date): "25 Oct"
const gameDay = d => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
const unitsText = x => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(1)}u`;
const betCount = n => `${n} bet${n === 1 ? '' : 's'}`;
// A market's running units since its rule changed, bet by bet in kickoff
// order, as a step line like the odds histories: green while in profit, red
// in a loss (a step across the dashed zero guide changes colour there), grey
// at 0. A tick where each game day starts, dated underneath where there's room.
function unitsWorm(r) {
  const bets = [...r.since.bets].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1
    : (a.row.kickoff_ts ?? 0) - (b.row.kickoff_ts ?? 0)));
  if (!bets.length) return '';
  const W = 240, H = 20, P = 2, LABEL = 10;
  let run = 0;
  const vals = [0, ...bets.map(b => (run += betProfit(b)))];
  const lo = Math.min(...vals), hi = Math.max(...vals);   // 0 among them
  const x = i => +(P + i / bets.length * (W - 2 * P)).toFixed(1);
  const y = v => +(hi === lo ? H / 2 : H - P - (v - lo) / (hi - lo) * (H - 2 * P)).toFixed(1);
  const sign = v => (v > 1e-9 ? 'up' : v < -1e-9 ? 'down' : 'flat');
  // One path per colour, each piece its own move: a value held until the
  // next bet settles, then the jump to the new one (split at zero)
  const d = { up: '', down: '', flat: '' };
  for (let i = 1; i <= bets.length; i++) {
    const a = vals[i - 1], b = vals[i];
    d[sign(a)] += `M${x(i - 1)},${y(a)}H${x(i)}`;
    if (sign(a) !== sign(b) && sign(a) !== 'flat' && sign(b) !== 'flat') {
      d[sign(a)] += `V${y(0)}`;
      d[sign(b)] += `M${x(i)},${y(0)}V${y(b)}`;
    } else {
      d[sign(b) === 'flat' ? sign(a) : sign(b)] += `M${x(i)},${y(a)}V${y(b)}`;
    }
  }
  const strokes = { up: SPARK_TONES.for, down: SPARK_TONES.against, flat: 'currentColor' };
  const paths = Object.entries(d).filter(([, p]) => p)
    .map(([k, p]) => `<path d="${p}" fill="none" stroke="${strokes[k]}" stroke-width="1.25" stroke-linejoin="round"/>`).join('');
  // Game days: a tick where each starts, a date where it clears the last one
  let ticks = '', labels = '', lastLabel = -Infinity;
  bets.forEach((b, i) => {
    if (i && b.date === bets[i - 1].date) return;
    const at = x(i);
    ticks += `<line x1="${at}" x2="${at}" y1="${H - 3}" y2="${H}" stroke="currentColor" stroke-width="0.75" opacity="0.7"/>`;
    if (at - lastLabel < 34 || at > W - 24) return;
    labels += `<text x="${at}" y="${H + LABEL - 1}" font-size="8" fill="currentColor"${i ? ' text-anchor="middle"' : ''}>${esc(gameDay(b.date))}</text>`;
    lastLabel = at;
  });
  const end = vals.at(-1);
  return `<svg width="${W}" height="${H + LABEL}" viewBox="0 0 ${W} ${H + LABEL}" class="block text-gray-500" aria-hidden="true">
    <line x1="${P}" x2="${W - P}" y1="${y(0)}" y2="${y(0)}" stroke="currentColor" stroke-width="0.75" stroke-dasharray="2 2" opacity="0.6"/>
    ${ticks}${paths}<circle cx="${x(bets.length)}" cy="${y(end)}" r="2" fill="${sign(end) === 'down' ? SPARK_TONES.against : sign(end) === 'up' ? SPARK_TONES.for : '#fbbf24'}"/>${labels}</svg>`;
}

function renderSinceChange() {
  const t = TABS.find(x => x.key === tab);
  const at = bookBasis() ? 'best bookie odds' : 'average odds';
  const oddsLabel = oddsText(oddsRangeOf(prefs));
  $('since-scope').textContent = `${t.label}${sport === 'all' ? '' : ' · ' + SPORT_LABELS[sport]}${oddsLabel ? ` · ${oddsLabel}` : ''} · `
    + `each market's rule as Most profitable set it after each game day's results · 1 unit a bet at the ${at} averaged while they showed value`;
  const report = rulesNow();
  if (!report) {
    $('since-headline').innerHTML = '';
    $('since-rows').innerHTML = stakesFailed ? ''
      : `<div class="space-y-1.5">${Array.from({ length: 4 }, () => '<span class="bsm-skeleton h-7 w-full block"></span>').join('')}</div>`;
    $('since-note').textContent = stakesFailed ? 'Could not load results. Try again in a moment.' : '';
    return;
  }
  const keys = modalKeys().filter(k => t.kinds.includes(k.split('|')[1].replace(':3', '')) && (sport === 'all' || k.startsWith(`${sport}|`)));
  const on = keys.filter(k => report[k]?.status === 'on'), off = keys.filter(k => report[k]?.status === 'off');
  const thin = keys.length - on.length - off.length;
  const total = on.reduce((a, k) => {
    const s = report[k].since;
    return { n: a.n + s.n, wins: a.wins + s.wins, units: a.units + s.units };
  }, { n: 0, wins: 0, units: 0 });
  const label = judgeLabel(fprefs());
  const edgeOn = r => { const t = edgeText(typedRange(r.edge, 0.01)); return t === 'any edge' ? `any ${label}` : `${label} ${t}`; };
  const ruleText = r => (r.status === 'on' ? edgeOn(r) : r.status === 'off' ? 'off' : 'not set');

  $('since-headline').innerHTML = on.length ? `
    <div class="flex items-baseline gap-2">
      <span class="text-2xl font-bold tabular-nums text-gray-100">${total.n ? unitsText(total.units) : '–'}</span>
      ${total.n ? `<span class="text-xs font-semibold ${signCls(total.units)}">${signedPct(total.units / total.n)} ROI</span>` : ''}
    </div>
    <div class="text-[11px] text-gray-500">${total.n ? `${betCount(total.n)}, ${wonCount(total.wins)} won` : 'No settled bets yet'} · ${on.length} market${on.length === 1 ? '' : 's'} on since ${on.length === 1 ? 'its' : 'their'} last change</div>`
    : `<div class="text-xs text-gray-500">${off.length ? 'Most profitable has every market here switched off.' : 'Too few settled bets here for Most profitable to set a rule yet.'}</div>`;

  const row = k => {
    const r = report[k], s = r.since, isOn = r.status === 'on';
    const was = r.prev && r.prev.status !== 'thin' ? ` (was ${ruleText(r.prev)})` : ' (first set then)';
    const fitted = `When set, it had made ${unitsText(r.units)} on ${betCount(r.n)}${r.roi != null ? ` (${signedPct(r.roi)})` : ''}${isOn ? ' in that range' : ' with value'}.`;
    const title = isOn
      ? `${marketTitle(k)}: ${ruleText(r)} since the results of ${gameDay(r.changed)}${was}. ${fitted} Since: ${s.n ? `${unitsText(s.units)} on ${betCount(s.n)}, ${wonCount(s.wins)} won (${signedPct(s.roi)})` : 'no settled bets yet'}.`
      : `${marketTitle(k)}: switched off since the results of ${gameDay(r.changed)}${was}. ${fitted} The bets with value it has left out since: ${s.n ? `${unitsText(s.units)} on ${betCount(s.n)} (${signedPct(s.roi)})` : 'none yet'}.`;
    return `<div class="py-1.5 border-t border-gray-700/60${isOn ? '' : ' opacity-60'}" title="${esc(title)}">
      <div class="flex items-baseline justify-between gap-2 text-xs">
        <span class="min-w-0 truncate font-semibold text-gray-200">${esc(marketTitle(k))}</span>
        <span class="shrink-0 tabular-nums font-semibold ${isOn && s.n ? signCls(s.units) : 'text-gray-500'}">${isOn ? (s.n ? unitsText(s.units) : '–') : 'Off'}</span>
      </div>
      <div class="flex items-baseline justify-between gap-2 text-[11px] text-gray-500 tabular-nums">
        <span class="min-w-0 truncate">${isOn ? `${esc(ruleText(r))} · ` : ''}since ${gameDay(r.changed)}</span>
        <span class="shrink-0">${isOn ? (s.n ? `${betCount(s.n)} · ${signedPct(s.roi, 0)}` : 'no bets yet')
          : s.n ? `left out ${s.n}: ${unitsText(s.units)}` : 'none left out'}</span>
      </div>
      ${s.n ? `<div class="mt-0.5 max-w-full overflow-hidden leading-none">${unitsWorm(r)}</div>` : ''}
    </div>`;
  };
  // Most profit first (more bets first on a tie); then the markets off, the
  // most their left-out bets lost first
  const won = k => report[k].since.units;
  on.sort((a, b) => won(b) - won(a) || report[b].since.n - report[a].since.n);
  off.sort((a, b) => won(a) - won(b));
  $('since-rows').innerHTML = [...on, ...off].map(row).join('');
  $('since-note').textContent = 'Most profitable is rebuilt as it stood after each game day (kickoff date, UTC): a market\'s rule changes when a day\'s results move the edge range that has made the most units, or switch it off. '
    + 'Only bets from game days after the change count, so none of them chose the rule. A rule that starts losing tends to be changed, though, which starts its count again, '
    + 'so these figures flatter it: the analysis page has the record of every rule in turn. '
    + (thin ? `${thin} market${thin === 1 ? '' : 's'} with under ${OPT_MIN_BETS} settled bets ${thin === 1 ? 'has' : 'have'} no rule yet. ` : '')
    + 'Hover a market for what it was before.';
}

// The tracked picks: the track record's pending count, and their markets
// for the Filters modal (?for=best_bets: only those, each once, not every
// pick; keep in step with best_bets.html's inline requests)
const RESULTS_PATH = 'best_bets/results?for=best_bets';
async function loadResults(pre) {
  try {
    results = await fetched(pre, RESULTS_PATH);
  } catch { /* the track record goes without them */ }
  renderTrackRecord();
}

// --- view switching ---------------------------------------------------------

// Upcoming / Multi Generator / Live / Recent, with how many bets are in play under the current filters
function renderViewSwitch() {
  const n = liveData ? liveRows().length : null;
  const item = (key, label, extra = '') => `
    <button type="button" data-view="${key}" role="tab" aria-selected="${key === view}"
            class="-mb-px pb-2 border-b-2 text-sm font-semibold flex items-center gap-1.5 transition-colors ${key === view
              ? 'border-amber-400 text-gray-100' : 'border-transparent text-gray-400 hover:text-gray-200'}">${label}${extra}</button>`;
  $('view-switch').innerHTML = item('upcoming', 'Upcoming')
    + item('multi', 'Multi Generator')
    + item('live', 'Live', n ? `<span class="inline-flex items-center gap-1 rounded-full bg-red-500/15 text-red-300 px-1.5 text-[11px] tabular-nums">
        <span class="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" aria-hidden="true"></span>${n}</span>` : '')
    + item('recent', 'Recent');
}

// The bets the Upcoming list's filters pass - each market's switch and edge
// range (by the judge), the odds range, the outlier rules - whatever the sport
// pills, day, My Teams or one line per side say: the Multi Generator's legs
// under "My Best Bets filters". keys: by rowKey; sides: the game, market and
// side (lineSideKey) of each standard line among them, whose alternates an
// insurance multi may take in its place.
function filteredBets() {
  const listed = candidates().filter(notStarted).map(r => listedAt(r)).filter(Boolean);
  return { keys: new Set(listed.map(rowKey)), sides: new Set(listed.filter(r => !r.alternate).map(lineSideKey)) };
}
// A leg's chance as the Stake column stakes on it at `price` (the Multi
// Generator's system multis): judging by the calibrated or predicted-close
// edge, its 90% low end; by the model, its edge cut to what settled bets like
// it have proven. null when the column would stake nothing on it there.
function stakeChance(r, price) {
  const judge = judgeBy();
  const at = { ...r, median: r.back, back: price };
  if (judge === 'cal') {
    const c = calib && calibrateBet(calib, at, { median: r.back, taken: price });
    return c && c.bookEdgeLo > 0 ? c.lo : null;
  }
  if (judge === 'close') {
    const lo = calib ? closeBet(calib, at, { median: r.back, taken: price })?.edgeLo : null;
    return lo > 0 ? Math.min(0.999, (1 + lo) / price) : null;
  }
  if (!model) return null;
  // The multis are staked at the level's Kelly fraction: a stake from a less
  // sure tier (a smaller fraction) comes in as the edge that makes it the same
  const s = stakeFor(liveBet(judge === 'book' ? { ...at, edge: stakeEdgeAt({ ...r, median: r.back }, price) ?? r.edge } : at), model);
  return s.kelly ? Math.min(0.999, (1 + s.kelly.edge * s.kelly.k / model.k) / price) : null;
}
// The Multi Generator's view of the page: the judge (its chances), the
// calibration, My bookies, and those bets (worked out when first asked for);
// the stake settings and each leg's staking chance (system multis), and a
// redraw for when its type changes what the page shows
function multiCtx() {
  let listed = null;
  const judge = judgeBy();
  return { api, calib, judge, prefs, filtered: () => (listed ||= filteredBets()).keys,
           filteredSides: () => (listed ||= filteredBets()).sides,
           stake: stakePrefs, stakeReady: judge === 'model' || judge === 'book' ? !!model || stakesFailed : calib !== null, stakeChance, refresh: render };
}
const renderView = () => view === 'live' ? renderLive() : view === 'recent' ? renderRecent()
  : view === 'multi' ? (multi ? multi.renderMulti(multiCtx()) : loadMulti()) : renderBets();

let multi = null;          // best-bets-multi.js, once loaded
let multiLoading = null;
// Loads the Multi Generator, and draws it if its view is up by then (the view
// is shown once it can be drawn)
function loadMulti() {
  multiLoading ??= import('./best-bets-multi.js').then(m => {
    multi = m;
    if (view === 'multi') render();
  });
  return multiLoading;
}

// --- filters ------------------------------------------------------------------

// The markets the Filters modal lists: every one of the sports on the page
// (upcoming, in play or settled), then any other market the data has
function modalKeys() {
  const rows = [...bets, ...(liveData?.rows || []), ...(recentData?.rows || []), ...(results?.picks || [])];
  const sports = Object.keys(SPORT_LABELS).filter(s => rows.some(r => r.sport === s));
  return filterKeys(sports.length ? sports : ['nfl', 'nhl'], rows.map(marketOf));
}

// { market: bets on show now in the view up, whatever the tab }
function marketCounts() {
  const counts = {};
  const rows = view === 'live' ? liveAll() : view === 'recent' ? recentRows() : upcomingRows();
  for (const r of rows) counts[marketOf(r)] = (counts[marketOf(r)] || 0) + 1;
  return counts;
}

// Column titles say which price they are
function renderHeads() {
  const book = bookBasis();
  const price = book ? 'the best price any one bookie offers (Betfair markets: the exchange\'s best back price)'
    : 'the median price across the bookies (Betfair markets: the exchange\'s best back price)';
  $('th-odds').title = `All at ${price}. Top: the price now, when last checked, with ▲ / ▼ for its latest move `
    + '(lengthened / shortened). Open: the first price recorded, whatever the edge was then. Best: the highest seen since it '
    + 'first showed value (or now, if higher). The line: the price at every check so far, the dot is now. Hover a price for its history.';
  $('dth-odds').title = `All at ${price}. Top: the price now, with ▲ / ▼ for its latest move; – once the bookies have taken it down, `
    + "or ≈ where they moved the line: about what this bet's line is worth now. Open: the first price recorded. Best: the highest seen "
    + 'since it first showed value. Was: the price when it was last listed under your filters. The line: the price at every check, the dot the latest.';
  $('lth-odds').title = $('rth-odds').title = `All at ${price}. Top: the price chosen in Odds at. Avg: the average while it showed value before kickoff, `
    + 'weighted by time. Open: the first price recorded. Best: the highest from when it first showed value to kickoff. Close: the last before kickoff.';
  $('filters-summary').textContent = `${prefsSummary(prefs, modalKeys())} · ${BASES[prefs.basis].toLowerCase()}`;
  const favs = prefs.books.length === 1 ? `★ ${bookLabel(prefs.books[0])}` : prefs.books.length ? `★ ${prefs.books.length}` : '';
  $('books-summary').textContent = [prefs.use == null ? 'all used' : `${prefs.use.length} used`, favs].filter(Boolean).join(' · ');
}

function render() {
  renderChrome();
  renderView();
  renderTrackRecord();
}

// Everything render() draws but the view and the track record (loadStakes
// draws those two a task apart)
function renderChrome() {
  noteSeen(upcomingRows(), true);
  const isLive = view === 'live', isRecent = view === 'recent', isMulti = view === 'multi', upcoming = view === 'upcoming';
  renderViewSwitch();
  renderTabs();
  $('bets-view').classList.toggle('hidden', !upcoming);
  $('multi-view').classList.toggle('hidden', !isMulti || !multi);
  $('live-view').classList.toggle('hidden', !isLive);
  $('recent-view').classList.toggle('hidden', !isRecent);
  // The Multi Generator has its own settings: the market tabs, sports, odds
  // range and My bookies don't apply (Filters does: its Judge by)
  for (const id of ['view-tabs', 'sport-pills', 'odds-wrap', 'books-btn']) $(id).classList.toggle('hidden', isMulti);
  // The Multi Generator's system multis are staked from the bank and Risk level too
  const staking = upcoming || (isMulti && multi?.multiType() === 'system');
  $('risk-wrap').classList.toggle('hidden', !staking);
  $('bank-wrap').classList.toggle('hidden', !staking);
  $('basis-wrap').classList.toggle('hidden', !isLive && !isRecent);
  $('sort-wrap').classList.toggle('hidden', !upcoming);
  $('live-sort-wrap').classList.toggle('hidden', !isLive);
  $('live-final-wrap').classList.toggle('hidden', !isLive);
  $('recent-sort-wrap').classList.toggle('hidden', !isRecent || !!periodOf(recentPrefs.period).archive);   // no order for totals
  $('my-teams-wrap').classList.toggle('hidden', !hasAnyTeams() || isMulti);
  renderHeads();
  if (!isMulti) renderSportPills();   // its sports are the generator's own: the page's choice is kept
  renderDayFilter();
  renderBookFilter();
}

function setParam(key, value) {
  const url = new URL(location.href);
  url.searchParams.set(key, value);
  history.replaceState(null, '', url);
}

function setTab(next) {
  tab = next;
  setParam('tab', tab);
  render();
}

const VIEWS = ['upcoming', 'multi', 'live', 'recent'];
function setView(next) {
  view = next;
  setParam('view', view);
  render();
  if (view === 'live' && Date.now() - liveLoadedAt > LIVE_MS) loadLive();
  else scheduleLive();   // 30 s while Live is up, 2 min otherwise
  if (view === 'recent' && Date.now() - recentLoadedAt > RECENT_MS) loadRecent();
  else scheduleRecent();   // every RECENT_MS while Recent is up
  if (view === 'multi' && multi?.poolStale()) multi.loadPool(api);   // the generator's prices, once looked at
}

// The view switch, and Recent's "in play" link to Live
for (const id of ['view-switch', 'recent-summary']) {
  $(id).addEventListener('click', e => {
    const b = e.target.closest('[data-view]');
    if (b && b.dataset.view !== view) setView(b.dataset.view);
  });
}
$('recent-summary').addEventListener('click', e => {
  const b = e.target.closest('[data-period]');
  if (!b || b.dataset.period === recentPrefs.period) return;
  recentPrefs.period = b.dataset.period;
  saveRecentPrefs();
  renderRecent();
});
$('recent-sort').addEventListener('change', e => {
  recentPrefs.sort = RECENT_SORTS.includes(e.target.value) ? e.target.value : 'time';
  saveRecentPrefs();
  render();
});

$('view-tabs').addEventListener('click', e => {
  const b = e.target.closest('[data-tab]');
  if (b && b.dataset.tab !== tab) setTab(b.dataset.tab);
});
$('sport-pills').addEventListener('click', e => {
  const b = e.target.closest('[data-sport]');
  if (b) { sport = b.dataset.sport; render(); }
});
$('day-filter').addEventListener('change', e => { day = e.target.value; render(); });
['odds-min', 'odds-max'].forEach(id => $(id).addEventListener('change', () => { savePrefs(); keepOptimised(); render(); }));
// "Most profitable" in the modal (and kept on it): from the settled bets the
// stakes load, judged as Filters says once the calibration it needs is in
const optimise = Object.assign(next => settledRows && optimiseMarkets(settledRows, next, modalKeys(), judgeEdgeOf(settledRows, next, calib) ?? null),
                               { ready: next => !!settledRows && judgeEdgeOf(settledRows, next ?? prefs, calib) !== undefined });
$('filters-btn').addEventListener('click', () => openFilters({
  prefs, keys: modalKeys(), counts: marketCounts(), opener: $('filters-btn'), optimise, fits,
  onChange: next => {
    const basisChanged = next.basis !== prefs.basis;
    prefs = next;
    storePrefs(prefs);
    buildModel();   // the stakes follow the price basis
    if (basisChanged) startCalibration();
    render();
    return marketCounts();
  },
}));
$('books-btn').addEventListener('click', () => openBooks({
  favs: prefs.books, use: prefs.use, rows: upcomingRows(), opener: $('books-btn'),
  onChange: ({ books, use }) => {
    prefs = { ...prefs, books, use };
    storePrefs(prefs);
    render();
  },
}));
$('bets-body').addEventListener('click', e => {
  if (e.target.closest('a')) return;   // the game's Multi Builder link
  const row = e.target.closest('tr[data-row]');
  if (row && shown[row.dataset.row]) openStats(shown[row.dataset.row]);
});
$('dropped-body').addEventListener('click', e => {
  if (e.target.closest('a')) return;
  const row = e.target.closest('tr[data-row]');
  if (row && droppedShown[row.dataset.row]) openStats(droppedShown[row.dataset.row]);
});
$('live-body').addEventListener('click', e => {
  if (e.target.closest('a')) return;
  const row = e.target.closest('tr[data-row]');
  if (row && liveShown[row.dataset.row]) openStats(liveShown[row.dataset.row]);
});
$('recent-body').addEventListener('click', e => {
  if (e.target.closest('a')) return;
  const row = e.target.closest('tr[data-row]');
  if (row && recentShown[row.dataset.row]) openStats(recentShown[row.dataset.row]);
});
$('stake-risk').addEventListener('change', e => {
  stakePrefs.risk = e.target.value;
  saveStakePrefs(stakePrefs);
  buildModel();
  renderView();
});
$('stake-balance').addEventListener('input', e => {
  const v = parseFloat(e.target.value);
  stakePrefs.balance = v > 0 ? v : null;
  saveStakePrefs(stakePrefs);
  renderView();
});
// Its own setting: the select is only filled once the bets are in
$('bookie-filter').addEventListener('change', e => {
  prefs = { ...prefs, bookFilter: e.target.value || null };
  storePrefs(prefs);
  render();
});
['sort-by', 'live-sort', 'live-final', 'my-teams-only', 'odds-basis'].forEach(id =>
  $(id).addEventListener('change', () => { savePrefs(); render(); }));
window.addEventListener(MY_TEAMS_CHANGED, () => { if (!$('content').classList.contains('hidden')) render(); });

installTapTips(document.body);

// --- keeping the list current -------------------------------------------------
// /api/best_bets again every BETS_MS while the page is in view (the backend
// caches a minute; the odds are checked every 15 minutes, every 15 near the
// start): new bets appear and started games go without a reload. In a
// background tab only while alerts are on, else again on coming back.
const BETS_MS = 120_000;
let betsLoadedAt = 0;
let betsTimer = 0;
let betsLoading = false;

function renderUpdated() {
  if (!checkedAt) return;
  const mins = Math.max(0, Math.round((Date.now() - new Date(checkedAt)) / 60000));
  const ago = mins < 60 ? `${mins} min` : mins < 2880 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} days`;
  $('updated').textContent = `Odds checked ${ago} ago`;
  $('updated').classList.remove('hidden');
}

function applyBets(data, initial = false) {
  bets = data.rows || [];
  dropped = data.dropped || [];
  checkedAt = data.checked_at || null;
  betsLoadedAt = Date.now();
  renderUpdated();
  const fresh = noteSeen(upcomingRows());
  if (initial) return;
  // With a bookie chosen, only the new bets with value there
  const listed = prefs.bookFilter && new Set(listedRows().map(rowKey));
  notifyNew(listed ? fresh.filter(r => listed.has(rowKey(r))) : fresh);
}

async function loadBets() {
  clearTimeout(betsTimer);
  if (betsLoading) return;
  betsLoading = true;
  let ok = true;
  try {
    const data = await api('best_bets');
    ok = !!data;                 // null: signed out or restricted, the gate card is up
    if (data) {
      applyBets(data);
      render();
    }
  } catch { /* keep what is on show: the next tick tries again */ }
  betsLoading = false;
  if (ok) scheduleBets();
}

function scheduleBets() {
  clearTimeout(betsTimer);
  if (document.hidden && !alertsOn()) return;
  betsTimer = setTimeout(loadBets, BETS_MS);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden || !betsLoadedAt) return;
  if (Date.now() - betsLoadedAt > 60_000) loadBets(); else scheduleBets();
});
setInterval(renderUpdated, 30_000);

// --- alerts ---------------------------------------------------------------------
// A browser notification for bets that start passing the filters at a
// refresh, while a tab with the page is open. This browser only.
const ALERTS_KEY = 'bsm_bb_alerts';
const canNotify = () => typeof Notification !== 'undefined';
const alertsOn = () => {
  try { return canNotify() && Notification.permission === 'granted' && localStorage.getItem(ALERTS_KEY) === '1'; } catch { return false; }
};

function renderAlerts() {
  const b = $('alerts-btn');
  b.classList.toggle('hidden', !canNotify());
  const on = alertsOn();
  b.setAttribute('aria-pressed', String(on));
  b.classList.toggle('border-amber-400', on);
  b.classList.toggle('text-amber-300', on);
  if (canNotify() && Notification.permission === 'denied') $('alerts-label').textContent = 'Alerts blocked';
  else $('alerts-label').textContent = on ? 'Alerts on' : 'Alerts off';
}

function notifyNew(rows) {
  if (!rows.length || !alertsOn()) return;
  const top = [...rows].sort((a, b) => b.edge - a.edge).slice(0, 3);
  const body = top.map(r => `${selectionText(r)} (${r.home_team} v ${r.away_team}) ${odds(r.back)}, edge ${signedPct(r.edge)}`).join('\n')
    + (rows.length > top.length ? `\nand ${rows.length - top.length} more` : '');
  try {
    const n = new Notification(`Best Bets: ${rows.length} new bet${rows.length === 1 ? '' : 's'}`, { body, tag: 'bsm-best-bets' });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* some browsers only notify from a service worker */ }
}

$('alerts-btn').addEventListener('click', async () => {
  if (alertsOn()) {
    try { localStorage.setItem(ALERTS_KEY, '0'); } catch { /* storage unavailable */ }
  } else if (canNotify()) {
    const perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (perm === 'granted') try { localStorage.setItem(ALERTS_KEY, '1'); } catch { /* storage unavailable */ }
  }
  renderAlerts();
  scheduleBets();
});

for (const id of ['live-unlisted', 'recent-unlisted']) {
  $(id).addEventListener('click', e => {
    if (!e.target.closest('[data-live-all]')) return;
    liveShowAll = !liveShowAll;
    try { sessionStorage.setItem(LIVE_ALL_KEY, liveShowAll ? '1' : '0'); } catch { /* storage unavailable */ }
    render();
  });
}

async function init() {
  // The requests best_bets.html's inline script sent before this module
  // loaded (window.__bbPre: {path: promise of its data or null}), where it
  // found a saved session; each one that answers null is asked again below
  const early = window.__bbPre || {};
  window.__bbPre = null;
  // The list first, then everything else the page opens with, asked for at
  // once rather than after the list is in (prefetch)
  const session = await getSession().catch(() => null);   // a failure: api() reads it again, inside the try below
  const list = early.best_bets ? fetched(early.best_bets, 'best_bets') : api('best_bets', session);
  const urlView = new URLSearchParams(location.search).get('view');
  const ahead = !session ? {} : Object.fromEntries(['results', 'live', ...(urlView === 'recent' ? ['recent'] : [])]
    .map(p => (p === 'results' ? RESULTS_PATH : `best_bets/${p}`))
    .map(path => [path.split(/[/?]/)[1], early[path] || prefetch(path, session)]));
  let data;
  try {
    data = await list;
  } catch {
    gateCard('Could not load Best Bets', 'Try again in a moment.');
    return;
  }
  if (!data) return;   // sign-in / restricted card is showing
  applyBets(data, true);
  renderAlerts();
  $('gate').innerHTML = '';
  $('content').classList.remove('hidden');
  applyPrefs();
  $('stake-risk').value = stakePrefs.risk;
  $('stake-balance').value = stakePrefs.balance ?? '';
  $('recent-sort').value = recentPrefs.sort;
  loadMyTeams();   // profile teams may arrive later; MY_TEAMS_CHANGED re-renders
  const wanted = new URLSearchParams(location.search).get('tab');
  tab = TABS.some(t => t.key === wanted) ? wanted : 'all';
  const wantedView = new URLSearchParams(location.search).get('view');
  view = VIEWS.includes(wantedView) ? wantedView : 'upcoming';
  render();
  scheduleBets();  // and keeps itself current
  loadResults(ahead.results);   // the track record fills in when it arrives
  // and the Stake column: the VM's model, with the analysis data's rows the
  // page reads, or without a current one the analysis data itself
  loadStakes(session ? early['best_bets/model'] || prefetch('best_bets/model', session) : null);
  loadLive(ahead.live);         // and the bets in play (the Live tab's count too)
  if (view === 'recent') loadRecent(ahead.recent);   // the settled ones only once looked at
  // The account's filters, where they differ from this browser's
  syncPrefs(prefs).then(remote => {
    if (!remote) return;
    prefs = remote;
    keepOptimised();
    applyPrefs();
    buildModel();
    ensureCalibration();   // a price basis of its own: the calibration for it
    render();
  }).catch(() => {});
  // The Multi Generator's code once the page is idle, so it opens at once later
  if ('requestIdleCallback' in window) requestIdleCallback(() => loadMulti(), { timeout: 10_000 });
  else setTimeout(loadMulti, 2000);
}

init();
