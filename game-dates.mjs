/**
 * Pure helper for build-injuries.mjs: each club's actual game date per NFL week,
 * from Sleeper's schedule (api.sleeper.app/schedule/nfl/regular/<season>, rows
 * { week, date: "YYYY-MM-DD" (ET), home, away, status }).
 *
 *   gameDatesFor(schedule, sundays) -> { "<week>": { "<TEAM>": "YYYY-MM-DD" } }
 *
 * Only the weeks in `sundays` ({ w: "YYYY-MM-DD" Sunday }) are kept, and a game
 * only when its date is within that week's Thursday..Monday window
 * [Sunday - 3 days, Sunday + 1 day]; a club with two such games keeps the
 * earliest. Team codes are upper-cased, WSH written as WAS (the schedule's and
 * rosters.json's spelling). A week with no kept game is {}. The page
 * (gameDateOf / injuryOutWeeks) prices a return date against these dates.
 */
const ALIAS = { WSH: "WAS", JAC: "JAX", LA: "LAR" };
const DAY = 86400000;
const iso = s => (/^\d{4}-\d{2}-\d{2}/.test(String(s || "")) ? String(s).slice(0, 10) : null);
const ms = d => Date.parse(`${d}T12:00:00Z`);

export function normTeam(t) {
  const u = String(t || "").trim().toUpperCase();
  return ALIAS[u] || u || null;
}

/** True when `date` is in the Thursday..Monday window around `sunday` (both ISO). */
export function inGameWindow(date, sunday) {
  const d = iso(date), s = iso(sunday);
  if (!d || !s) return false;
  const k = Math.round((ms(d) - ms(s)) / DAY);
  return k >= -3 && k <= 1;
}

export function gameDatesFor(schedule, sundays) {
  const out = {};
  for (const w of Object.keys(sundays || {})) out[w] = {};
  for (const g of Array.isArray(schedule) ? schedule : []) {
    const w = String(g && g.week), d = iso(g && g.date);
    if (!d || !out[w] || !inGameWindow(d, sundays[w])) continue;
    for (const t of [normTeam(g.home), normTeam(g.away)]) {
      if (!t) continue;
      if (!out[w][t] || d < out[w][t]) out[w][t] = d;
    }
  }
  return out;
}
