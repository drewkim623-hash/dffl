/**
 * NFL week dates. Week 1's Sunday is the first Sunday on or after Sleeper's
 * state.season_start_date; each later week is 7 days on. Dates are worked at
 * noon UTC so no DST shift can move a day.
 */

/** The Sunday of week w (1-based), ISO "YYYY-MM-DD". */
export function sundayOfWeek(seasonStartDate, w) {
  const d = new Date(`${String(seasonStartDate).slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + ((7 - d.getUTCDay()) % 7) + 7 * (w - 1));
  return d.toISOString().slice(0, 10);
}

/** { [w]: "YYYY-MM-DD" } for every week fromWeek .. toWeek inclusive. */
export function weekSundays(seasonStartDate, fromWeek, toWeek) {
  const out = {};
  for (let w = fromWeek; w <= toWeek; w++) out[w] = sundayOfWeek(seasonStartDate, w);
  return out;
}

/**
 * The fantasy week a date falls in: the first week whose Sunday is on or after
 * it, or null when it is past every known Sunday (or no date). Used for an
 * IR / PUP start date (irSince).
 */
export function weekOfStart(sundays, startISO) {
  if (!startISO) return null;
  const d = String(startISO).slice(0, 10);
  const hit = Object.entries(sundays || {}).filter(([, sun]) => sun >= d)
    .map(([w]) => Number(w)).sort((a, b) => a - b)[0];
  return hit || null;
}
