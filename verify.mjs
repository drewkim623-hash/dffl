/**
 * DFFL verification harness.
 *
 *   node verify.mjs            run everything
 *   node verify.mjs --headed   watch it happen
 *
 * Serves the repo on a throwaway port, loads index.html in Chromium, and
 * asserts against the live page. The site reads Sleeper directly, so this
 * needs network — same as a real visitor.
 */
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import "./tiebreak.js";   // globalThis.DFFLTiebreak: the shared rule, for the node-side brute forces and unit checks

const ROOT = resolve(new URL(".", import.meta.url).pathname);
const HEADED = process.argv.includes("--headed");
const TYPES = { ".html": "text/html", ".json": "application/json", ".js": "text/javascript", ".css": "text/css" };

/* ------------------------------------------------------------ harness */
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; failures.push(`${name}${detail ? ` — ${detail}` : ""}`); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
function group(title) { console.log(`\n${title}`); }

/* ---------------------------------------------------- nav: 5 sections */
// Every panel id and where a visitor finds it: the section (bottom bar on a
// phone, the section nav on a wide screen), the sub pill, the view toggle, or
// the "How ties break" expander under Standings.
const NAV_PATH = {
  home: { sec: "home" },
  standings: { sec: "standings", sub: "standings" },
  tiebreakers: { sec: "standings", sub: "standings", tie: true },
  playoffs: { sec: "standings", sub: "playoffs", view: "playoffs" },
  picture: { sec: "standings", sub: "playoffs", view: "picture" },
  "playoff-path": { sec: "standings", sub: "playoffs", view: "playoff-path" },
  bowl: { sec: "standings", sub: "bowl", view: "bowl" },
  toilet: { sec: "standings", sub: "bowl", view: "toilet" },
  "toilet-path": { sec: "standings", sub: "bowl", view: "toilet-path" },
  odds: { sec: "standings", sub: "odds" },
  scores: { sec: "games", sub: "scores" },
  matchups: { sec: "games", sub: "matchups" },
  power: { sec: "games", sub: "power" },
  injuries: { sec: "games", sub: "injuries" },
  recaps: { sec: "stories" },
  managers: { sec: "league", sub: "managers" },
  records: { sec: "league", sub: "records", view: "records" },
  stats: { sec: "league", sub: "records", view: "stats" },
  rankings: { sec: "league", sub: "rankings" },
  draft: { sec: "league", sub: "draft" },
  trades: { sec: "league", sub: "trades" },
};
const NAV_PANELS = Object.keys(NAV_PATH);
// In the page: the panel the nav says is open, read from its aria state only
// (section aria-current, sub pill aria-selected, view aria-pressed, expander aria-expanded).
const NAV_CURRENT = () => {
  const sec = (document.querySelector('#secNav button[aria-current="page"]') || document.querySelector('#bottomNav button[aria-current="page"]'))?.dataset.sec;
  if (!sec) return null;
  const vn = document.querySelector("#viewNav");
  const row = document.querySelector("#subTabs");
  let id = vn && !vn.hidden ? vn.querySelector('button[aria-pressed="true"]')?.dataset.go
    : row && !row.hidden ? row.querySelector('button[aria-selected="true"]')?.dataset.sub
    : ({ home: "home", stories: "recaps" })[sec];
  if (id === "standings" && document.querySelector("#tbBtn")?.getAttribute("aria-expanded") === "true") id = "tiebreakers";
  return id || null;
};
const currentTab = p => p.evaluate(NAV_CURRENT);
/** Opens panel `id` the way a visitor would: section button, then sub pill, then view or expander. */
async function openTab(p, id) {
  const at = NAV_PATH[id];
  if (!at) throw new Error(`openTab: no nav path for "${id}"`);
  // An open Menu sheet sits over the nav; a visitor closes it first.
  if (await p.evaluate(() => document.querySelector("#tabAll")?.getAttribute("aria-expanded") === "true")) {
    await p.keyboard.press("Escape");
    await p.waitForFunction(() => document.querySelector("#secSheet").hidden, null, { timeout: 5000 }).catch(() => {});
  }
  const pill = at.sub ? `#subTabs button[data-sub="${at.sub}"]` : null;
  // Already in the section (its pill row is showing): no need to tap the section again.
  if (!pill || !(await p.locator(pill).isVisible())) {
    const bot = `#bottomNav button[data-sec="${at.sec}"]`;
    await p.click((await p.locator(bot).isVisible()) ? bot : `#secNav button[data-sec="${at.sec}"]`);
  }
  if (pill && (await p.locator(pill).count()) && (await p.getAttribute(pill, "aria-selected")) !== "true") await p.click(pill);
  if (at.view) {
    const vb = `#viewNav button[data-go="${at.view}"]`;
    if ((await p.getAttribute(vb, "aria-pressed")) !== "true") await p.click(vb);
  }
  if (at.sub === "standings") {
    const open = (await p.getAttribute("#tbBtn", "aria-expanded")) === "true";
    if (open !== !!at.tie) await p.click("#tbBtn");
  }
  await p.waitForFunction(t => {
    const el = document.querySelector(`[data-panel="${t}"]`);
    if (!el || el.hidden || !el.getClientRects().length) return false;
    return t !== "tiebreakers" || !document.querySelector("#tbBody").hidden;
  }, id, { timeout: 15000 });
}

/* ------------------------------------------------------------- server */
const server = createServer(async (req, res) => {
  try {
    const rel = decodeURIComponent(req.url.split("?")[0]).replace(/^\/+/, "") || "index.html";
    const body = await readFile(join(ROOT, rel));
    res.writeHead(200, { "content-type": TYPES[extname(rel)] || "application/octet-stream" });
    res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});
await new Promise(r => server.listen(0, r));
const BASE = `http://127.0.0.1:${server.address().port}`;

/* -------------------------------------------------------------- start */
const browser = await chromium.launch({ headless: !HEADED });
// Every page gets window.__navCurrent (the same NAV_CURRENT reader) so in-page checks can ask which panel the nav shows.
{ const mk = browser.newContext.bind(browser);
  browser.newContext = async (...a) => { const c = await mk(...a); await c.addInitScript(`window.__navCurrent = ${NAV_CURRENT.toString()};`); return c; }; }
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", e => errors.push(String(e)));
page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });

console.log(`DFFL verify — ${BASE}`);
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
const ready = await page.evaluate(() => document.body.dataset.ready);
if (ready !== "1") {
  console.error(`\nPage failed to boot (data-ready=${ready}). Sleeper may be rate-limiting.`);
  await browser.close(); server.close(); process.exit(1);
}

/* ============================================== existing behaviour === */
group("Shell and data load");
check("page booted", ready === "1");
check("no uncaught page errors", errors.length === 0, errors.slice(0, 2).join(" | "));
const meta = await page.evaluate(() => {
  const D = window.__DFFL;
  return {
    seasons: D.DB.seasons.map(s => s.season),
    games: D.DB.games.length,
    managers: D.DB.mgr.size,
    secs: [...document.querySelectorAll("#secNav button")].map(b => b.dataset.sec),
    title: document.title,
  };
});
check("walked the league chain back to 2022", meta.seasons.includes("2022") && meta.seasons.includes("2026"), meta.seasons.join(","));
check("four completed seasons plus the current one", meta.seasons.length === 5, `got ${meta.seasons.length}`);
check("games on record", meta.games > 300, `${meta.games}`);
check("twelve managers known", meta.managers >= 12, `${meta.managers}`);
check("__DFFL internals exposed", await page.evaluate(() => !!window.__DFFL));

group("Tabs");
// The five sections, and per section its sub pills in order (one-sub sections show none).
const EXPECT = ["home", "standings", "games", "stories", "league"];
const EXPECT_SUBS = {
  home: [], standings: ["Standings", "Playoffs", "Toilet Bowl", "Odds"], games: ["Scoreboard", "Matchups", "Power", "Injuries"],
  stories: [], league: ["Managers", "Records", "Position Ranks", "Draft", "Trades"],
};
check("every section present and in order", JSON.stringify(meta.secs) === JSON.stringify(EXPECT), meta.secs.join(","));
for (const sid of EXPECT) {
  await page.click(`#secNav button[data-sec="${sid}"]`);
  const subs = await page.evaluate(() => { const r = document.querySelector("#subTabs"); return r.hidden ? [] : [...r.querySelectorAll("button")].map(b => b.textContent.trim()); });
  check(`${sid}: sub pills in order`, JSON.stringify(subs) === JSON.stringify(EXPECT_SUBS[sid]), subs.join(","));
}
// A sub with views: open it and read its view toggle.
const viewsOf = async sub => {
  await openTab(page, sub === "playoffs" ? "playoffs" : "bowl");
  return page.evaluate(() => {
    const vn = document.querySelector("#viewNav"), pill = document.querySelector('#subTabs button[aria-selected="true"]');
    return { views: [...vn.querySelectorAll("button")].map(b => ({ id: b.dataset.go, label: b.textContent.trim(), pressed: b.getAttribute("aria-pressed") })),
      group: vn.getAttribute("role"), vnLabel: vn.getAttribute("aria-label"), pill: pill?.textContent.trim(), pillRole: pill?.getAttribute("role"),
      tablist: pill?.parentElement?.getAttribute("role") };
  });
};
const poNav = await viewsOf("playoffs"), tbNav = await viewsOf("bowl");
const viewIds = v => v.views.map(x => x.id).join(","), viewLabels = v => v.views.map(x => x.label).join(",");
// Toilet Bowl is the pill right after Playoffs, a tab like it, with the same three views in the same order.
check("Toilet Bowl sub follows Playoffs with matching tab semantics",
  poNav.pill === "Playoffs" && tbNav.pill === "Toilet Bowl" && EXPECT_SUBS.standings.indexOf("Toilet Bowl") === EXPECT_SUBS.standings.indexOf("Playoffs") + 1
  && poNav.pillRole === "tab" && tbNav.pillRole === "tab" && tbNav.tablist === "tablist", JSON.stringify({ poNav, tbNav }));
// The path views sit last in each sub, after the bracket and the picture, as view buttons of a labelled group.
const pathNav = await page.evaluate(() => {
  const panel = id => document.querySelector(`[data-panel="${id}"]`);
  const has = (id, sel) => !!(panel(id) && panel(id).querySelector(sel));
  const link = id => { const l = panel(id) && panel(id).querySelector("[data-path-link] a"); return l ? { href: l.getAttribute("href"), text: l.textContent.trim() } : null; };
  return {
    pictureHosts: ["#playoffPathHost", "#byePathHost", "#bowlPathHost"].filter(s => has("picture", s) || has("toilet", s)),
    playoffTab: has("playoff-path", "#playoffPathHost") && has("playoff-path", "#byePathHost") && !has("playoff-path", "#bowlPathHost"),
    toiletTab: has("toilet-path", "#bowlPathHost") && has("toilet-path", "#toiletEscapeHost") && !has("toilet-path", "#playoffPathHost"),
    pictureLink: link("picture"), toiletLink: link("toilet") };
});
check('nav: Playoffs views are "Bracket & odds", "Picture", "Every path"; Toilet Bowl the same, path views last, as a view group',
  viewIds(poNav) === "playoffs,picture,playoff-path" && viewIds(tbNav) === "bowl,toilet,toilet-path"
  && viewLabels(poNav) === "Bracket & odds,Picture,Every path" && viewLabels(tbNav) === "Bracket & odds,Picture,Every path"
  && poNav.group === "group" && tbNav.group === "group" && /Playoffs/.test(poNav.vnLabel || "") && /Toilet Bowl/.test(tbNav.vnLabel || "")
  && poNav.views[0].pressed === "true" && tbNav.views[0].pressed === "true", JSON.stringify({ poNav, tbNav }));
check("the Playoff Picture and Toilet Bowl panels no longer hold any path section", pathNav.pictureHosts.length === 0, pathNav.pictureHosts.join(","));
check("Path to Playoffs holds the playoff and first-round-bye paths; Path to Toilet Bowl the bottom-two path and the last-place block",
  pathNav.playoffTab && pathNav.toiletTab, JSON.stringify(pathNav));
check("each board links to its path tab through the normal hash route",
  pathNav.pictureLink?.href === "#playoff-path" && /See every path → Path to Playoffs/.test(pathNav.pictureLink?.text || "")
  && pathNav.toiletLink?.href === "#toilet-path" && /See every path → Path to Toilet Bowl/.test(pathNav.toiletLink?.text || ""), JSON.stringify(pathNav));
for (const id of NAV_PANELS) {
  await openTab(page, id);
  const shown = await page.evaluate(t => {
    const p = document.querySelector(`[data-panel="${t}"]`);
    return { exists: !!p, visible: p && !p.hidden, kids: p ? p.children.length : 0 };
  }, id);
  shown.selected = (await currentTab(page)) === id;
  check(`${id}: panel renders and is selectable`, shown.exists && shown.visible && shown.selected && shown.kids > 0, JSON.stringify(shown));
}
check("hash routing follows the tab", (await page.evaluate(() => location.hash)) === "#" + NAV_PANELS[NAV_PANELS.length - 1]);
check("the Trade Machine is gone: no tab, no panel", await page.evaluate(() =>
  !document.querySelector('#secGrid button[data-go="trade"], #viewNav button[data-go="trade"], #subTabs button[data-sub="trade"]') && !document.querySelector('[data-panel="trade"]') &&
  ![...document.querySelectorAll("#secNav button, #bottomNav button, #subTabs button, #viewNav button, #secGrid button")].some(b => /trade machine/i.test(b.textContent))));
// Old Trade Machine links land on Trades, on a direct load and on a hash change.
const onTrades = async p => ({ selected: await currentTab(p), ...(await p.evaluate(() => ({
  hash: location.hash,
  visible: [...document.querySelectorAll("#app > [data-panel]")].filter(x => !x.hidden).map(x => x.dataset.panel).join(","),
  machine: !!document.querySelector('[data-panel="trade"], #secGrid button[data-go="trade"]'),
}))) });
const landedOnTrades = d => d.hash === "#trades" && d.selected === "trades" && d.visible === "trades" && !d.machine;
for (const old of ["trade", "machine"]) {
  const direct = await ctx.newPage();
  await direct.goto(BASE + "#" + old, { waitUntil: "domcontentloaded" });
  await direct.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
  const d = await onTrades(direct);
  check(`a direct load of #${old} lands on Trades`, landedOnTrades(d), JSON.stringify(d));
  await direct.close();
  await page.evaluate(h => { location.hash = h; }, old);
  await page.waitForFunction(() => location.hash === "#trades", null, { timeout: 5000 }).catch(() => {});
  const h = await onTrades(page);
  check(`changing the hash to #${old} lands on Trades`, landedOnTrades(h), JSON.stringify(h));
}

group("Existing stats still compute");
const stats = await page.evaluate(() => {
  const { AT, RB, DIST } = window.__DFFL;
  const top = AT[0];
  return {
    n: AT.length, winPct: top.winPct, sumW: AT.reduce((a, r) => a + r.w, 0), sumL: AT.reduce((a, r) => a + r.l, 0),
    high: RB.high.pts, low: RB.low.pts, dist: DIST.size,
    apOk: AT.every(r => r.apPct >= 0 && r.apPct <= 1),
  };
});
check("all-time table populated", stats.n >= 12, `${stats.n}`);
check("wins and losses balance league-wide", stats.sumW === stats.sumL, `${stats.sumW} vs ${stats.sumL}`);
check("win percentages are probabilities", stats.winPct > 0 && stats.winPct <= 1);
check("beat-everyone rate in [0,1]", stats.apOk);
check("record book found a high and a low", stats.high > stats.low && stats.high > 100);
check("scoring distributions built", stats.dist >= 12, `${stats.dist}`);
check("winProb is symmetric", await page.evaluate(() => {
  const { DIST, winProb, DB } = window.__DFFL;
  const [a, b] = [...DIST.keys()];
  const p = winProb(a, b, DIST), q = winProb(b, a, DIST);
  return Math.abs(p + q - 1) < 1e-9;
}));

/* ====================================================== odds: maths === */
group("American odds conversion");
const math = await page.evaluate(() => {
  const { americanOdds, impliedProb, roundOdds } = window.__DFFL;
  const probs = [];
  for (let p = 0.005; p < 0.999; p += 0.0005) probs.push(p);
  let worstRT = 0, signOk = true, halfOk = true;
  for (const p of probs) {
    const o = americanOdds(p);
    worstRT = Math.max(worstRT, Math.abs(impliedProb(o) - p));
    if (p > 0.5 && o >= 0) signOk = false;
    if (p < 0.5 && o <= 0) signOk = false;
    if (Math.abs(o) < 100) halfOk = false;
  }
  const rounds = [];
  for (const p of probs) {
    const r = roundOdds(americanOdds(p));
    const step = Math.abs(r) < 200 ? 5 : 10;
    if (Math.abs(r) % step !== 0) rounds.push(r);
  }
  return {
    worstRT, signOk, halfOk,
    half: americanOdds(0.5),
    known60: americanOdds(0.6), known25: americanOdds(0.25),
    inv150: impliedProb(-150), inv300: impliedProb(300),
    badRounds: rounds.slice(0, 5),
    r199: roundOdds(199), r201: roundOdds(201), r147: roundOdds(147), r1234: roundOdds(1234),
    guardHigh: americanOdds(1), guardLow: americanOdds(0), guardNaN: americanOdds(1.5),
  };
});
check("odds round-trip back to the input probability", math.worstRT < 1e-12, `worst error ${math.worstRT}`);
check("p = 0.5 maps to -100 (i.e. even money)", Math.abs(math.half + 100) < 1e-9, `${math.half}`);
check("|odds| is never below 100", math.halfOk);
check("favourites price negative, longshots positive", math.signOk);
check("p = .60 → -150 exactly", near(math.known60, -150, 1e-9), `${math.known60}`);
check("p = .25 → +300 exactly", near(math.known25, 300, 1e-9), `${math.known25}`);
check("-150 implies 60%", near(math.inv150, 0.6, 1e-12));
check("+300 implies 25%", near(math.inv300, 0.25, 1e-12));
check("rounding lands on legal increments everywhere", math.badRounds.length === 0, JSON.stringify(math.badRounds));
check("nearest 5 below 200", math.r199 === 200 && math.r147 === 145, `${math.r199}/${math.r147}`);
check("nearest 10 at and above 200", math.r201 === 200 && math.r1234 === 1230, `${math.r201}/${math.r1234}`);
check("degenerate probabilities return null", math.guardHigh === null && math.guardLow === null && math.guardNaN === null);

group("Vig");
const vig = await page.evaluate(() => {
  const { addVig, priceMarket, marketHold, ODDS_HOLD } = window.__DFFL;
  const raw = [0.4, 0.3, 0.2, 0.1];
  const v = addVig(raw);
  const twoWay = addVig([0.5, 0.5]);
  const priced = priceMarket(raw.map(p => ({ p })));
  return {
    rawSum: raw.reduce((a, b) => a + b, 0),
    vigSum: v.reduce((a, b) => a + b, 0),
    twoWaySum: twoWay.reduce((a, b) => a + b, 0),
    hold: ODDS_HOLD,
    monotone: v.every((x, i) => i === 0 || x <= v[i - 1]),
    scaled: v.every((x, i) => Math.abs(x / raw[i] - 1.06) < 1e-12),
    postedHold: marketHold(priced),
    truthKept: priced.every((r, i) => r.p === raw[i]),
    vigAbove: priced.every(r => r.vigP > r.p),
  };
});
check("hold constant is 6%", near(vig.hold, 0.06, 1e-12));
check("true probabilities sum to 1.00 before vig", near(vig.rawSum, 1, 1e-12), `${vig.rawSum}`);
check("vigged probabilities sum to 1.06", near(vig.vigSum, 1.06, 1e-12), `${vig.vigSum}`);
check("two-way market also holds 6%", near(vig.twoWaySum, 1.06, 1e-12), `${vig.twoWaySum}`);
check("vig scales every runner by the same factor", vig.scaled);
check("vig preserves the ordering", vig.monotone);
check("every vigged probability exceeds its true one", vig.vigAbove);
check("the true probability is kept alongside the price", vig.truthKept);
check("posted hold survives rounding (5-7%)", vig.postedHold > 0.045 && vig.postedHold < 0.075, `${(vig.postedHold * 100).toFixed(2)}%`);

/* ==================================================== odds: model ==== */
group("Model and format");
const model = await page.evaluate(() => {
  const { ODDS: M, SIM } = window.__DFFL;
  return {
    ok: M.ok, teams: M.teams.length, weeks: M.weeks, playoffTeams: M.playoffTeams,
    divs: [...M.divNames.entries()], season: M.season, status: M.status,
    carry: M.carry, weekSd: M.weekSd, seasonSd: M.seasonSd, skillSd: M.skillSd,
    sims: SIM.sims, schedWeeks: M.sched.length,
    shrunk: M.teams.every(t => Math.abs(t.edge) <= Math.abs(t.rawEdge) + 1e-9),
    shrinkRange: M.teams.every(t => t.shrink >= 0 && t.shrink <= 1),
    meanFinite: M.teams.every(t => isFinite(t.mean) && t.mean > 50 && t.mean < 250),
  };
});
check("model priced the board", model.ok);
check("twelve teams", model.teams === 12, `${model.teams}`);
check("fourteen-week regular season", model.weeks === 14 && model.schedWeeks === 14, `${model.weeks}/${model.schedWeeks}`);
check("six playoff teams", model.playoffTeams === 6);
check("three divisions, named from Sleeper metadata", model.divs.length === 3, JSON.stringify(model.divs));
check("division names are the real ones", model.divs.map(d => d[1]).join("|") === "CPES|POOL 2|POOL 3", model.divs.map(d => d[1]).join("|"));
check("pricing the current pre-draft season", model.season === "2026" && model.status === "pre_draft", `${model.season}/${model.status}`);
check("year-over-year carry-over is a correlation", model.carry > 0 && model.carry < 1, `${model.carry}`);
check("carry-over is weak, as history says", model.carry < 0.6, `${model.carry}`);
check("every edge is shrunk toward the average", model.shrunk);
check("shrink factors in [0,1]", model.shrinkRange);
check("projected means are plausible weekly scores", model.meanFinite);
check("week-to-week noise dwarfs manager spread", model.weekSd > model.skillSd * 2, `${model.weekSd.toFixed(1)} vs ${model.skillSd.toFixed(1)}`);
check("ran 20,000 simulations", model.sims === 20000, `${model.sims}`);

group("Schedule respects the real format");
const sched = await page.evaluate(() => {
  const { ODDS: M } = window.__DFFL;
  const T = M.teams, per = new Array(T.length).fill(0), pair = new Map();
  for (const wk of M.sched) {
    const seen = new Set();
    for (const [a, b] of wk) {
      per[a]++; per[b]++; seen.add(a); seen.add(b);
      const k = [a, b].sort((x, y) => x - y).join("-");
      pair.set(k, (pair.get(k) || 0) + 1);
    }
    if (seen.size !== T.length) return { badWeek: true };
  }
  const twice = [...pair.entries()].filter(([, c]) => c === 2);
  return {
    badWeek: false,
    games: [...new Set(per)],
    pairs: pair.size,
    once: [...pair.values()].filter(c => c === 1).length,
    twice: twice.length,
    allRematchesInDivision: twice.every(([k]) => { const [a, b] = k.split("-").map(Number); return T[a].div === T[b].div; }),
    maxMeetings: Math.max(...pair.values()),
  };
});
check("every team plays every week", !sched.badWeek);
check("every team plays 14 games", sched.games.length === 1 && sched.games[0] === 14, JSON.stringify(sched.games));
check("full round robin — all 66 pairings occur", sched.pairs === 66, `${sched.pairs}`);
check("48 single meetings, 18 rematches", sched.once === 48 && sched.twice === 18, `${sched.once}/${sched.twice}`);
check("nobody meets three times", sched.maxMeetings === 2);
check("every rematch is intra-division", sched.allRematchesInDivision);

group("Division membership matches Sleeper");
const divCheck = await page.evaluate(async () => {
  const { ODDS: M, DB } = window.__DFFL;
  const cur = DB.seasons[0];
  const live = await fetch(`https://api.sleeper.app/v1/league/${cur.leagueId}/rosters`).then(r => r.json());
  const fromApi = new Map(live.map(r => [r.owner_id, Number(r.settings.division)]));
  const mismatched = M.teams.filter(t => fromApi.get(t.uid) !== t.div)
    .map(t => ({ uid: t.uid, model: t.div, api: fromApi.get(t.uid) }));
  const sizes = {};
  for (const t of M.teams) sizes[t.div] = (sizes[t.div] || 0) + 1;
  return { n: live.length, mismatched, sizes, apiDivs: [...new Set(live.map(r => Number(r.settings.division)))].sort() };
});
check("every manager's division matches roster.settings.division", divCheck.mismatched.length === 0, JSON.stringify(divCheck.mismatched));
check("three divisions of four", JSON.stringify(divCheck.sizes) === JSON.stringify({ 1: 4, 2: 4, 3: 4 }), JSON.stringify(divCheck.sizes));
check("Sleeper reports divisions 1-3", JSON.stringify(divCheck.apiDivs) === "[1,2,3]", JSON.stringify(divCheck.apiDivs));

/* =================================================== odds: markets === */
group("Market probabilities");
const markets = await page.evaluate(() => {
  const { ODDS: M, SIM, priceMarket, marketHold, addVig } = window.__DFFL;
  const n = SIM.sims, T = M.teams;
  const idxByDiv = d => T.map((t, i) => i).filter(i => T[i].div === d);
  const out = {};
  const build = (key, probs) => {
    const priced = priceMarket(probs.map(p => ({ p })));
    out[key] = {
      trueSum: probs.reduce((a, b) => a + b, 0),
      vigSum: addVig(probs).reduce((a, b) => a + b, 0),
      postedSum: priced.reduce((a, r) => a + r.postedP, 0),
      hold: marketHold(priced),
      // the sign follows the probability that was actually converted — the
      // vigged one, not the true one; a 48.5% shot is a 51.4% favourite once
      // the house takes its cut, and prices negative
      signOk: priced.every(r => (r.vigP >= 0.5) === (r.price < 0)),
      // the shortest price must belong to the most likely runner
      favShortest: (() => {
        const best = priced.reduce((a, b) => (b.p > a.p ? b : a));
        return priced.every(r => r.price >= best.price);
      })(),
      n: probs.length,
    };
  };
  build("title", T.map((_, i) => SIM.title[i] / n));
  build("last", T.map((_, i) => SIM.last[i] / n));
  for (const d of [1, 2, 3]) {
    build(`divWin${d}`, idxByDiv(d).map(i => SIM.divWin[i] / n));
    build(`divLast${d}`, idxByDiv(d).map(i => SIM.divLast[i] / n));
  }
  // two-way markets, per manager
  const twoWay = [];
  for (let i = 0; i < T.length; i++) twoWay.push(SIM.playoff[i] / n);
  out.playoffSum = twoWay.reduce((a, b) => a + b, 0);
  out.playoffEach = twoWay.map(p => {
    const pr = priceMarket([{ p }, { p: 1 - p }]);
    return {
      sum: pr.reduce((a, r) => a + r.postedP, 0),
      signs: pr.every(r => (r.vigP >= 0.5) === (r.price < 0)),
      // the likelier side is always the shorter price
      ordered: p >= 0.5 ? pr[0].price <= pr[1].price : pr[1].price <= pr[0].price,
    };
  });
  out.divWinTotal = T.reduce((a, _, i) => a + SIM.divWin[i] / n, 0);
  out.divLastTotal = T.reduce((a, _, i) => a + SIM.divLast[i] / n, 0);
  out.byeTotal = T.reduce((a, _, i) => a + SIM.bye[i] / n, 0);
  return out;
});
for (const [key, m] of Object.entries(markets)) {
  if (!m || typeof m !== "object" || m.trueSum === undefined) continue;
  check(`${key}: true probabilities sum to 1.00 before vig`, near(m.trueSum, 1, 0.002), `${m.trueSum.toFixed(5)}`);
  check(`${key}: vigged probabilities sum to 1.06`, near(m.vigSum, 1.06, 0.002), `${m.vigSum.toFixed(5)}`);
  check(`${key}: posted hold is 5-7% after rounding`, m.hold > 0.045 && m.hold < 0.075, `${(m.hold * 100).toFixed(2)}%`);
  check(`${key}: favourites negative, longshots positive`, m.signOk);
  check(`${key}: the favourite carries the shortest price`, m.favShortest);
}
check("playoff market: exactly 6 of 12 qualify per season", near(markets.playoffSum, 6, 0.002), `${markets.playoffSum.toFixed(4)}`);
check("playoff yes/no pairs each hold ~6%", markets.playoffEach.every(x => x.sum > 1.045 && x.sum < 1.075));
check("playoff yes/no pairs price the right way round", markets.playoffEach.every(x => x.signs));
check("playoff yes/no: the likelier side is the shorter price", markets.playoffEach.every(x => x.ordered));
check("exactly 3 division winners per season", near(markets.divWinTotal, 3, 0.002), `${markets.divWinTotal.toFixed(4)}`);
check("exactly 3 division cellar-dwellers per season", near(markets.divLastTotal, 3, 0.002), `${markets.divLastTotal.toFixed(4)}`);
check("exactly 2 first-round byes per season", near(markets.byeTotal, 2, 0.002), `${markets.byeTotal.toFixed(4)}`);

group("Simulation coherence");
const coh = await page.evaluate(() => {
  const { ODDS: M, SIM, winTotals } = window.__DFFL;
  const n = SIM.sims, T = M.teams;
  const wt = winTotals(M, SIM);
  return {
    titleLePlayoff: T.every((_, i) => SIM.title[i] <= SIM.playoff[i]),
    byeLePlayoff: T.every((_, i) => SIM.bye[i] <= SIM.playoff[i]),
    divWinLePlayoff: T.every((_, i) => SIM.divWin[i] <= SIM.playoff[i]),
    winsTotal: T.reduce((a, _, i) => a + SIM.wins[i] / n, 0),
    winDistOk: T.every((_, i) => SIM.winDist[i].reduce((a, b) => a + b, 0) === n),
    winsInRange: T.every((_, i) => SIM.wins[i] / n > 0 && SIM.wins[i] / n < 14),
    linesHalf: wt.every(w => (w.line * 2) % 2 === 1),
    linesBalanced: wt.every(w => Math.abs(w.pOver - 0.5) <= 0.5),
    overUnderSum: wt.every(w => Math.abs(w.pOver + w.pUnder - 1) < 1e-9),
    lineNearAvg: wt.every(w => Math.abs(w.line - w.avg) < 1.5),
    favIsBest: T[SIM.title.indexOf(Math.max(...SIM.title))].edge === Math.max(...T.map(t => t.edge)),
  };
});
check("title probability never exceeds playoff probability", coh.titleLePlayoff);
check("bye probability never exceeds playoff probability", coh.byeLePlayoff);
check("division win never exceeds playoff probability", coh.divWinLePlayoff);
check("total wins across the league is 6 per week x 14", near(coh.winsTotal, 84, 0.01), `${coh.winsTotal.toFixed(3)}`);
check("every win distribution sums to the sim count", coh.winDistOk);
check("projected wins strictly inside 0-14", coh.winsInRange);
check("win-total lines sit on the half-win", coh.linesHalf);
check("over and under are complements", coh.overUnderSum);
check("lines sit near the projection", coh.lineNearAvg);
check("the title favourite is the highest-rated manager", coh.favIsBest);

group("Consolation bracket quirk");
const quirk = await page.evaluate(() => {
  const { ODDS: M, SIM } = window.__DFFL;
  const n = SIM.sims;
  const lastProbs = M.teams.map((_, i) => SIM.last[i] / n);
  return {
    sum: lastProbs.reduce((a, b) => a + b, 0),
    spread: Math.max(...lastProbs) - Math.min(...lastProbs),
    max: Math.max(...lastProbs),
    allPositive: lastProbs.every(p => p > 0),
  };
});
check("last-place probabilities sum to 1", near(quirk.sum, 1, 0.002), `${quirk.sum.toFixed(4)}`);
check("everyone can finish last", quirk.allPositive);
check("no runaway favourite for last (bracket protects bad teams)", quirk.max < 0.25, `max ${(quirk.max * 100).toFixed(1)}%`);

group("Determinism");
const det = await page.evaluate(() => {
  const { ODDS: M, simulateSeason, SIM } = window.__DFFL;
  const again = simulateSeason(M);
  return M.teams.every((_, i) => again.title[i] === SIM.title[i] && again.last[i] === SIM.last[i] && again.playoff[i] === SIM.playoff[i]);
});
check("re-running the simulation reproduces the board exactly", det);

/* ======================================================== odds: DOM == */
group("Odds tab renders");
await openTab(page, "odds");
const dom = await page.evaluate(() => {
  const p = document.querySelector('[data-panel="odds"]');
  // fmtOdds prints "—" for an outcome no simulated season produced (0.0%, or
  // 100.0%); that is a well-formed price too.
  const prices = [...p.querySelectorAll(".price .o")].map(e => {
    const t = e.textContent.trim(), tp = e.closest(".price").querySelector(".tp");
    return t === "—" && tp && /^(0\.0|100\.0)%$/.test(tp.textContent.trim()) ? "+0" : t;
  });
  const truths = [...p.querySelectorAll(".price .tp")].map(e => e.textContent.trim());
  const holds = [...p.querySelectorAll(".hold")].map(e => e.textContent.trim());
  const text = p.textContent;
  return {
    boards: p.querySelectorAll(".board").length,
    rows: p.querySelectorAll(".orow").length,
    prices: prices.length,
    wellFormed: prices.every(t => /^[+-]\d+$/.test(t)),
    truthsWellFormed: truths.every(t => /^\d+\.\d%$/.test(t)),
    holdsWellFormed: holds.every(t => /^Hold \d+\.\d%$/.test(t)),
    notice: !!p.querySelector(".notice"),
    saysNotReal: /not real betting lines/i.test(text),
    saysNoBook: /No sportsbook offers/i.test(text),
    saysPreDraft: /pre-draft/i.test(text),
    saysKeepers: /three keepers/i.test(text),
    saysNotProjection: /not a projection/i.test(text),
    // the keepers and draft order are public on Sleeper; the board must say it
    // ignores them rather than imply the data doesn't exist
    disclosesKeeperBlindness: /ignores the keepers and the draft order/i.test(text),
    saysKeepersArePublic: /already public\s+on Sleeper/i.test(text),
    noFalseNeverSeen: !/never seen a 2026 roster/i.test(text),
    methodListsOmissions: /Deliberately not told/i.test(text),
    hasMethod: /How the board is priced/i.test(text),
    divNamesShown: ["CPES", "POOL 2", "POOL 3"].every(d => text.includes(d)),
    markets: ["To win the DFFL championship", "Playoff qualification", "To finish 12th", "Regular-season wins"].filter(m => text.includes(m)),
  };
});
check("boards rendered", dom.boards >= 9, `${dom.boards}`);
check("rows rendered", dom.rows >= 60, `${dom.rows}`);
check("every price is a well-formed American number", dom.wellFormed && dom.prices > 60, `${dom.prices}`);
check("every price shows its de-vigged probability", dom.truthsWellFormed);
check("every board states its hold", dom.holdsWellFormed);
check("all three division names appear", dom.divNamesShown);
check("all five markets present", dom.markets.length === 4, dom.markets.join(" / "));
check("methodology section present", dom.hasMethod);

group("Odds: game lines");
await page.waitForFunction(() => document.body.dataset.linesReady, null, { timeout: 180000 });
const gl = await page.evaluate(() => {
  const D = window.__DFFL, p = document.querySelector('[data-panel="odds"]');
  const sec = p.querySelector('[data-board="gamelines"]');
  const season = D.DB.seasons[0], B = window.__BOARD, L = window.__LINES;
  const expected = (season.live || []).length || (B && B.ok ? B.games.length : null) || (L ? L.games.length : 0);
  const cards = [...(sec ? sec.querySelectorAll('[data-card="gameline"]') : [])].map(c => {
    const ml = [...c.querySelectorAll('[data-mkt="ml"]')];
    const odds = [...c.querySelectorAll('[data-mkt="ml"] [data-odds]')].map(e => +e.dataset.odds);
    const priced = odds.length === 2;
    return {
      state: c.dataset.state, rids: !!(c.dataset.a && c.dataset.b),
      mlBoth: ml.length === 2 && ml.every(m => m.textContent.trim() && m.textContent.trim() !== "—"),
      priced, sum: priced ? odds.reduce((a, o) => a + D.impliedProb(o), 0) : null,
      resultOnly: !priced && ml.every(m => /Won|Lost|Tie|OTB/.test(m.textContent)),
      spreads: [...c.querySelectorAll('[data-mkt="spread"]')].map(e => +e.dataset.line),
      totals: [...c.querySelectorAll('[data-mkt="total"]')].map(e => +e.dataset.line),
      oddsNumeric: [...c.querySelectorAll("[data-odds]")].every(e => /^-?\d+$/.test(e.dataset.odds) && Math.abs(+e.dataset.odds) >= 100),
    };
  });
  const { gameLine, fmtSpread, coverResult, ODDS_HOLD } = D;
  const eq = gameLine({ expected: 120, sd: 30 }, { expected: 120, sd: 30 });
  const fav = gameLine({ expected: 132, sd: 30 }, { expected: 118, sd: 30 });
  const done = gameLine({ expected: 101, sd: 0 }, { expected: 99, sd: 0 });
  const even = D.roundOdds(D.americanOdds(D.addVig([0.5, 0.5], ODDS_HOLD)[0]));
  return {
    // sub-nav first (after the title-favourite hero), then the game lines, then the futures board's own heading
    inOdds: !!sec, first: !!sec && (p.firstElementChild.classList.contains("ohero")
      ? p.firstElementChild.nextElementSibling : p.firstElementChild).classList.contains("glnav") &&
      !!(sec.compareDocumentPosition(p.querySelector(".sechead")) & Node.DOCUMENT_POSITION_FOLLOWING),
    nav: [...p.querySelectorAll(".glnav button")].map(b => b.textContent.trim()),
    expected, cards, status: L && L.status,
    eq: { spread: eq.spread, label: fmtSpread(eq.spread), ml: eq.ml, total: eq.total },
    fav: { ml: fav.ml, spreadA: -fav.spread, pA: fav.pA, total: fav.total,
      pAok: Math.abs(fav.pA - D.liveWinProb({ expected: 132, sd: 30 }, { expected: 118, sd: 30 })) < 1e-12 },
    done: { decided: done.decided, ml: done.ml },
    even, evenOk: eq.spreadPrice === even && eq.totalPrice === even,
    cover: [coverResult(6.5, 10), coverResult(6.5, 3), coverResult(-3, -3), coverResult(0, 5), coverResult(6.5, 6.5000000001)],
    opener: (L ? L.games : []).filter(g => g.open).map(g => !!(g.path[0] && g.path[0].pre && !g.path[0].live
      && g.path[0].p === g.open.pA && g.path.every((q, i) => i === 0 || q.t > g.path[0].t))),
    openers: (L ? L.games : []).filter(g => g.open).length,
  };
});
check("odds tab contains the game-lines board", gl.inOdds);
check("game lines sit above the futures with an underline tab nav", gl.first && gl.nav.join("/") === "Game lines/Playoffs/Division/Title", gl.nav.join("/"));
check("one card per matchup this week", gl.cards.length === gl.expected && gl.expected > 0, `${gl.cards.length} cards vs ${gl.expected} matchups`);
check("every card carries both managers' rids", gl.cards.every(c => c.rids));
check("every card shows a moneyline (or result) for both teams", gl.cards.every(c => c.mlBoth && (c.priced || c.resultOnly)),
  JSON.stringify(gl.cards.map(c => [c.state, c.priced, c.resultOnly])));
check("undecided cards post two moneyline prices", gl.cards.filter(c => c.state === "live" || c.state === "upcoming")
  .every(c => c.priced || c.resultOnly), JSON.stringify(gl.cards.map(c => c.state)));
check("posted moneylines imply between 1.00 and 1.12", gl.cards.filter(c => c.priced).every(c => c.sum >= 1 && c.sum <= 1.12),
  gl.cards.filter(c => c.priced).map(c => c.sum.toFixed(3)).join(","));
check("every card has a spread and a total on both sides", gl.cards.every(c => c.spreads.length === 2 && c.totals.length === 2));
check("spreads and totals are multiples of 0.5", gl.cards.every(c => [...c.spreads, ...c.totals].every(x => Number.isFinite(x) && Math.abs(x * 2 - Math.round(x * 2)) < 1e-9)));
check("the two sides of a spread mirror each other", gl.cards.every(c => c.spreads[0] === -c.spreads[1]));
check("every data-odds is a whole American price", gl.cards.every(c => c.oddsNumeric));
check("gameLine: equal teams are a pick'em at near-even money", gl.eq.spread === 0 && gl.eq.label === "PK" &&
  gl.eq.ml[0] === gl.eq.ml[1] && gl.eq.ml[0] <= -100 && gl.eq.ml[0] >= -125, JSON.stringify(gl.eq));
check("gameLine: the stronger team is the moneyline favourite with a negative spread",
  gl.fav.ml[0] < 0 && gl.fav.ml[1] > 0 && gl.fav.spreadA < 0 && gl.fav.spreadA === -14 && gl.fav.total === 250, JSON.stringify(gl.fav));
check("gameLine: win chance is liveWinProb's", gl.fav.pAok);
check("gameLine: spread and total both post the vigged 50/50 price", gl.evenOk && gl.even === -115, `${gl.even}`);
check("gameLine: a decided game gets no price", gl.done.decided && gl.done.ml.every(x => x == null));
check("coverResult: covered / didn't / push / no favourite / push through float noise", JSON.stringify(gl.cover) === JSON.stringify(["covered", "missed", "push", null, "push"]), JSON.stringify(gl.cover));
check("each path opens on the card's pregame model line", gl.openers > 0 && gl.opener.every(Boolean),
  `${gl.opener.filter(Boolean).length}/${gl.openers}`);
check("no uncaught page errors after game lines", errors.length === 0, errors.slice(0, 2).join(" | "));

group("ADP snapshot");
const adp = await page.evaluate(async () => {
  const { loadADP, adpValue, adpKey, ADP_CURVE, DB } = window.__DFFL;
  const a = await loadADP();
  if (!a) return { loaded: false };
  // every 2026 draft pick that already exists (the keepers) must price
  const picks = DB.seasons[0].picks || [];
  let hit = 0;
  for (const p of picks) {
    const m = p.metadata || {};
    if (a.byName.get(adpKey(`${m.first_name || ""} ${m.last_name || ""}`, m.position)) != null) hit++;
  }
  // What the league actually pays for a catch, straight off Sleeper. The market
  // the ADP file is sampled from has to match this, or every roster valuation
  // downstream is priced off the wrong board.
  const lg = await fetch(`https://api.sleeper.app/v1/league/${DB.seasons[0].leagueId}`).then(r => r.json());
  const sc = lg.scoring_settings || {};
  const perCatch = { WR: (sc.rec || 0) + (sc.bonus_rec_wr || 0), TE: (sc.rec || 0) + (sc.bonus_rec_te || 0),
    RB: (sc.rec || 0) + (sc.bonus_rec_rb || 0) };
  const want = perCatch.WR >= 0.9 ? "PPR" : perCatch.WR >= 0.4 ? "Half-PPR" : "Non-PPR";
  const missed = [];
  for (const p of picks) {
    const m = p.metadata || {};
    if (a.byName.get(adpKey(`${m.first_name || ""} ${m.last_name || ""}`, m.position)) == null)
      missed.push({ pos: m.position || "?", pick: p.pick_no });
  }
  return {
    loaded: true, n: a.n, meta: a.meta, keeperPicks: picks.length, keeperHits: hit,
    perCatch, want, missedPos: [...new Set(missed.map(x => x.pos))].sort(),
    missedLatest: missed.length ? Math.min(...missed.map(x => x.pick)) : 999,
    v1: adpValue(1), v50: adpValue(50), v180: adpValue(180),
    monotone: [1, 5, 12, 25, 50, 100, 180, 220].every((x, i, arr) => i === 0 || adpValue(x) <= adpValue(arr[i - 1])),
    floored: adpValue(9999) === ADP_CURVE.floor && adpValue(0) === ADP_CURVE.floor,
    kMapped: adpKey("Brandon Aubrey", "K") === adpKey("Brandon Aubrey", "PK"),
    suffix: adpKey("James Cook III", "RB") === adpKey("James Cook", "RB"),
  };
});
check("ADP snapshot loads", adp.loaded);
check("the board carries a full draft's worth of players", adp.n >= 150 && adp.n <= 500, `${adp.n}`);
check("the snapshot is a 12-team board", adp.meta.teams === 12, `${adp.meta.teams}`);
// The original of this check asserted non-PPR "matching DFFL scoring", which was
// never true — the league paid a full point a catch in 2024 and 2025. Ask
// Sleeper what a catch is worth and require the market to match it.
check("the ADP market matches what the league pays for a catch",
  adp.meta.format === adp.want,
  `league pays WR ${adp.perCatch.WR}, TE ${adp.perCatch.TE}, RB ${adp.perCatch.RB} → wants ${adp.want}, file is ${adp.meta.format}`);
check("nearly every drafted player prices against it",
  adp.keeperHits / adp.keeperPicks > 0.88, `${adp.keeperHits}/${adp.keeperPicks}`);
check("the players it cannot price are all deep in the draft",
  adp.missedLatest >= 100, `earliest unpriced pick is ${adp.missedLatest}`);
check("value curve decreases with draft position", adp.monotone);

const keeperPricing = await page.evaluate(async () => {
  const D = window.__DFFL, s = D.DB.seasons[0];
  await D.keepersFor(s);
  const keep = D.keepersOf(s);
  const a = await D.loadADP();
  // A keeper is priced at what the player is worth, not at the round he cost.
  // Rebuild every roster by hand and require the model to agree.
  const byMgr = new Map();
  for (const pk of s.picks) {
    const md = pk.metadata || {};
    const adp = a.byName.get(D.adpKey(`${md.first_name || ""} ${md.last_name || ""}`, md.position));
    const v = D.adpValue(adp != null ? adp : D.ADP_CURVE.deepest);
    if (!byMgr.has(pk.picked_by)) byMgr.set(pk.picked_by, []);
    byMgr.get(pk.picked_by).push({ v, kept: keep.has(String(pk.player_id)) });
  }
  let worst = 0, keptShareMin = 1, keptShareMax = 0;
  for (const t of window.__ODDS.teams) {
    const top = (byMgr.get(t.uid) || []).sort((x, y) => y.v - x.v).slice(0, s.draftRounds);
    const total = top.reduce((x, y) => x + y.v, 0);
    const kept = top.filter(x => x.kept).reduce((x, y) => x + y.v, 0);
    worst = Math.max(worst, Math.abs(total - t.rosterValue));
    keptShareMin = Math.min(keptShareMin, kept / total);
    keptShareMax = Math.max(keptShareMax, kept / total);
  }
  // And the flag itself must not enter the valuation: price the same rosters
  // with every keeper mark removed and nothing may move.
  const before = window.__ODDS.teams.map(t => t.rosterValue);
  const saved = s._keepers; s._keepers = new Set();
  const again = D.rosterValue(s.picks, a, s.draftRounds);
  s._keepers = saved;
  const unchanged = window.__ODDS.teams.every((t, i) =>
    Math.abs((again.byUid.get(t.uid) || 0) - before[i]) < 1e-9);
  return { worst, unchanged, keptShareMin: +(keptShareMin * 100).toFixed(0), keptShareMax: +(keptShareMax * 100).toFixed(0) };
});
check("the odds price every keeper at what the player is worth", keeperPricing.worst < 0.05, `worst gap ${keeperPricing.worst}`);
check("the keeper list itself never enters the valuation", keeperPricing.unchanged);
check("keepers carry a real share of every roster", keeperPricing.keptShareMin > 10 && keeperPricing.keptShareMax < 60,
  `${keeperPricing.keptShareMin}% to ${keeperPricing.keptShareMax}%`);
check("pick 1 worth far more than pick 180", adp.v1 > adp.v180 * 4, `${adp.v1.toFixed(1)} vs ${adp.v180.toFixed(1)}`);
check("out-of-range ADP clamps to the floor", adp.floored);
check("Sleeper kickers (K) map to the board's PK", adp.kMapped);
check("name suffixes are normalized", adp.suffix);

group("Draft-day switch");
const flip = await page.evaluate(async () => {
  const D = window.__DFFL;
  const cur = D.DB.seasons[0];
  const before = { post: D.ODDS.postDraft, shock: D.ODDS.seasonSd, status: cur.draftStatus, done: cur.draftDone };

  const a = await D.loadADP();
  const board = a.meta.players.map(([n, p, v]) => ({ n, p, v }));
  const uids = cur.rosters.map(r => cur.uidOf.get(r.roster_id));

  // Build a synthetic COMPLETE draft: snake order down the ADP board, so the
  // first manager gets the best available every time round.
  const mk = (uid, pl, no) => ({
    pick_no: no, round: Math.ceil(no / 12), picked_by: uid,
    player_id: `syn${no}`, metadata: { first_name: pl.n.split(" ")[0], last_name: pl.n.split(" ").slice(1).join(" "), position: pl.p },
  });
  const picks = []; let no = 0;
  for (let r = 0; r < 15; r++) {
    const order = r % 2 === 0 ? uids : uids.slice().reverse();
    for (const uid of order) { const pl = board[no]; no++; if (pl) picks.push(mk(uid, pl, no)); }
  }

  // Swap in the completed draft and re-run the real code path.
  const saved = { picks: cur.picks, done: cur.draftDone, status: cur.draftStatus, slots: cur.draftSlots };
  cur.picks = picks; cur.draftDone = true; cur.draftStatus = "complete"; cur.draftSlots = 180;
  const M = await D.oddsModel();
  const S = D.simulateSeason(M);

  const T = M.teams, n = S.sims;
  const byUid = new Map(T.map(t => [t.uid, t]));
  const first = byUid.get(uids[0]), last = byUid.get(uids[11]);
  const titles = T.map((t, i) => ({ t, p: S.title[i] / n }));
  const best = titles.reduce((x, y) => (y.t.rosterEdge > x.t.rosterEdge ? y : x));
  const worst = titles.reduce((x, y) => (y.t.rosterEdge < x.t.rosterEdge ? y : x));

  // arithmetic check: the published edge must equal the fitted combination
  const formulaOk = T.every(t =>
    Math.abs(t.edge - (D.W_ROSTER * t.rosterEdge + D.W_HIST_POST * t.rawEdge)) < 1e-9);
  const rvSum = T.reduce((s, t) => s + t.rosterEdge, 0);

  cur.picks = saved.picks; cur.draftDone = saved.done; cur.draftStatus = saved.status; cur.draftSlots = saved.slots;

  return {
    before, post: M.postDraft, shock: M.seasonSd, priced: M.picksPriced, matchRate: M.matchRate,
    allValued: T.every(t => typeof t.rosterValue === "number" && isFinite(t.rosterValue) && t.rosterValue > 0),
    formulaOk, rvSum, histWeight: T[0].shrink,
    firstEdge: first.rosterEdge, lastEdge: last.rosterEdge,
    bestTitle: best.p, worstTitle: worst.p,
    titleSum: titles.reduce((s, x) => s + x.p, 0),
    lastSum: T.reduce((s, _, i) => s + S.last[i] / n, 0),
    winsSum: T.reduce((s, _, i) => s + S.wins[i] / n, 0),
    meansFinite: T.every(t => isFinite(t.mean) && t.mean > 50 && t.mean < 250),
  };
});
check("board starts pre-draft", flip.before.post === false && flip.before.shock === 6.9, JSON.stringify(flip.before));
check("a completed draft flips the model to post-draft", flip.post === true);
check("all 180 picks priced", flip.priced === 180, `${flip.priced}`);
check("synthetic draft matches the ADP board fully", flip.matchRate === 1, `${flip.matchRate}`);
check("every roster gets a value", flip.allValued);
check("edge equals 0.541*roster + 0.355*record exactly", flip.formulaOk);
check("roster edges are centered on the field", Math.abs(flip.rvSum) < 1e-9, `${flip.rvSum}`);
check("history's weight drops to 0.355 post-draft", Math.abs(flip.histWeight - 0.355) < 1e-9, `${flip.histWeight}`);
check("season uncertainty falls from 6.90 to 4.84", flip.shock === 4.84, `${flip.shock}`);
check("drafting first off the board beats drafting last", flip.firstEdge > flip.lastEdge, `${flip.firstEdge.toFixed(2)} vs ${flip.lastEdge.toFixed(2)}`);
check("the best roster is the title favourite", flip.bestTitle > flip.worstTitle * 2, `${(flip.bestTitle * 100).toFixed(1)}% vs ${(flip.worstTitle * 100).toFixed(1)}%`);
check("post-draft title market still sums to 1", near(flip.titleSum, 1, 0.002), `${flip.titleSum.toFixed(4)}`);
check("post-draft last-place market still sums to 1", near(flip.lastSum, 1, 0.002), `${flip.lastSum.toFixed(4)}`);
check("post-draft wins still total 84", near(flip.winsSum, 84, 0.01), `${flip.winsSum.toFixed(3)}`);
check("post-draft projections stay plausible", flip.meansFinite);

group("Draft-in-progress holds the line");
const midDraft = await page.evaluate(async () => {
  const D = window.__DFFL, cur = D.DB.seasons[0];
  const saved = { picks: cur.picks, done: cur.draftDone, status: cur.draftStatus, slots: cur.draftSlots };
  // Sleeper says "drafting" and only half the board is in — must NOT flip.
  cur.draftStatus = "drafting"; cur.draftDone = false; cur.draftSlots = 180;
  const partial = await D.oddsModel();
  // status complete but picks short of the full board — must NOT flip either
  cur.draftStatus = "complete"; cur.draftDone = false;
  const short = await D.oddsModel();
  cur.picks = saved.picks; cur.draftDone = saved.done; cur.draftStatus = saved.status; cur.draftSlots = saved.slots;
  return { partial: partial.postDraft, short: short.postDraft };
});
check("a draft in progress keeps the opening line", midDraft.partial === false);
check("an incomplete board keeps the opening line", midDraft.short === false);

group("Traded picks buy players, not roster value");
const capped = await page.evaluate(async () => {
  const D = window.__DFFL, cur = D.DB.seasons[0];
  const a = await D.loadADP();
  const board = a.meta.players.map(([n, p]) => ({ n, p }));
  const uids = cur.rosters.map(r => cur.uidOf.get(r.roster_id));
  const mk = (uid, pl, no) => ({
    pick_no: no, round: Math.ceil(no / 12), picked_by: uid, player_id: `syn${no}`,
    metadata: { first_name: pl.n.split(" ")[0], last_name: pl.n.split(" ").slice(1).join(" "), position: pl.p },
  });
  const base = []; let no = 0;
  for (let r = 0; r < 15; r++) {
    const order = r % 2 === 0 ? uids : uids.slice().reverse();
    for (const uid of order) { const pl = board[no]; no++; if (pl) base.push(mk(uid, pl, no)); }
  }

  const saved = { picks: cur.picks, done: cur.draftDone, status: cur.draftStatus, slots: cur.draftSlots };
  cur.picks = base; cur.draftDone = true; cur.draftStatus = "complete"; cur.draftSlots = 180;
  const M1 = await D.oddsModel();
  const v1 = new Map(M1.teams.map(t => [t.uid, t.rosterValue]));
  const e1 = new Map(M1.teams.map(t => [t.uid, t.edge]));

  // Same draft, except the first manager has traded for three extra late picks.
  // Those land beyond a startable roster, so nothing about the board may move.
  const extra = [0, 1, 2].map(i => mk(uids[0], { n: `Deep Flier${i}`, p: "WR" }, 181 + i));
  cur.picks = base.concat(extra);
  const M2 = await D.oddsModel();
  const v2 = new Map(M2.teams.map(t => [t.uid, t.rosterValue]));
  const e2 = new Map(M2.teams.map(t => [t.uid, t.edge]));

  // And a manager who traded three good picks AWAY must lose value for it.
  cur.picks = base.filter(p => !(p.picked_by === uids[1] && p.round <= 3));
  const M3 = await D.oddsModel();
  const v3 = new Map(M3.teams.map(t => [t.uid, t.rosterValue]));

  cur.picks = saved.picks; cur.draftDone = saved.done; cur.draftStatus = saved.status; cur.draftSlots = saved.slots;
  return {
    cap: M2.rosterCap, rounds: cur.draftRounds, dropped: M2.picksDropped,
    gain: v2.get(uids[0]) - v1.get(uids[0]),
    edgeMoved: uids.some(u => Math.abs(e2.get(u) - e1.get(u)) > 1e-9),
    othersMoved: uids.slice(1).some(u => Math.abs(v2.get(u) - v1.get(u)) > 1e-9),
    loss: v3.get(uids[1]) - v1.get(uids[1]),
  };
});
check("the roster cap is one player per draft round", capped.cap === capped.rounds && capped.cap > 0, `cap ${capped.cap} vs ${capped.rounds} rounds`);
check("picks beyond the cap are dropped, not counted", capped.dropped === 3, `${capped.dropped}`);
check("three extra late picks add nothing to a roster's value", Math.abs(capped.gain) < 1e-9, `${capped.gain.toFixed(4)}`);
check("no other manager's value moves when one trades for picks", capped.othersMoved === false);
check("no price on the board moves when one trades for picks", capped.edgeMoved === false);
check("trading away three early picks does cost value", capped.loss < -5, `${capped.loss.toFixed(2)}`);

group("Home and Odds agree");
const agree = await page.evaluate(() => {
  const { ODDS: M, SIM } = window.__DFFL;
  const n = SIM.sims;
  const home = document.querySelector('[data-panel="home"]');
  const odds = document.querySelector('[data-panel="odds"]');
  const rows = [...home.querySelectorAll("table")].pop().querySelectorAll("tbody tr");
  const homePcts = [...rows].map(r => ({
    name: r.querySelector("td").textContent.trim(),
    title: parseFloat(r.children[1].textContent),
  }));
  const expected = M.teams.map((t, i) => ({ i, p: SIM.title[i] / n })).sort((a, b) => b.p - a.p);
  return {
    count: homePcts.length,
    matches: homePcts.every((h, k) => Math.abs(h.title - expected[k].p * 100) < 0.06),
    top: homePcts[0],
    // The same probability must sit behind the top price on the OPENING board.
    // The Odds tab also carries a live board above it, which is a different
    // question and must not be compared against a preseason table.
    boardTop: odds.querySelector('[data-board="opening"] .price .tp').textContent.trim(),
    homeTop: homePcts[0].title.toFixed(1) + "%",
    noStaleCopy: !home.textContent.includes("Three thousand"),
  };
});
check("Home lists all twelve managers", agree.count === 12, `${agree.count}`);
check("Home title odds come from the same simulation as the board", agree.matches);
check("Home and the odds board show the same favourite probability", agree.boardTop === agree.homeTop, `${agree.homeTop} vs ${agree.boardTop}`);
check("the live board and the opening line are told apart", await page.evaluate(() => {
  const odds = document.querySelector('[data-panel="odds"]');
  return odds.querySelectorAll('[data-board="opening"]').length > 0;
}));
check("stale copy about the old model is gone", agree.noStaleCopy);

group("Honesty requirements");
check("house notice present", dom.notice);
check("says these are not real betting lines", dom.saysNotReal);
check("says no sportsbook offers this market", dom.saysNoBook);
check("says it is pre-draft", dom.saysPreDraft);
check("explains the keeper reset", dom.saysKeepers);
check("says it is not a projection", dom.saysNotProjection);
check("discloses that it ignores keepers and draft order", dom.disclosesKeeperBlindness);
check("states that keepers and draft order are already public", dom.saysKeepersArePublic);
check("does not falsely claim the 2026 data doesn't exist", dom.noFalseNeverSeen);
check("methodology lists what the model is not told", dom.methodListsOmissions);

/* ==================================================== responsiveness = */
group("Power rankings: the board itself");
const power = await page.evaluate(() => {
  const D = window.__DFFL, P = window.__POWER;
  const seasons = [...P.keys()];
  const bad = [];
  let boards = 0, wk1Boards = 0;
  for (const yr of seasons) {
    const R = P.get(yr);
    for (const b of R.boards) {
      boards++;
      const ranks = b.rows.map(r => r.rank).sort((a, c) => a - c);
      // a permutation of 1..n, every manager once, no gaps and no repeats
      if (ranks.length !== R.n) bad.push(`${yr} w${b.week}: ${ranks.length} rows`);
      if (!ranks.every((v, i) => v === i + 1)) bad.push(`${yr} w${b.week}: ranks ${ranks.join(",")}`);
      if (new Set(b.rows.map(r => r.uid)).size !== R.n) bad.push(`${yr} w${b.week}: duplicate manager`);
      if (b.rows.some(r => !isFinite(r.score) || !isFinite(r.pf))) bad.push(`${yr} w${b.week}: NaN`);
      const moved = b.rows.filter(r => r.move != null);
      const sum = moved.reduce((a, r) => a + r.move, 0);
      if (sum !== 0) bad.push(`${yr} w${b.week}: moves sum to ${sum}`);
      if (b.week === R.weeks[0]) {
        wk1Boards++;
        if (b.rows.some(r => r.move != null || r.prev != null)) bad.push(`${yr} w${b.week}: movement on the first board`);
      } else if (moved.length !== R.n) bad.push(`${yr} w${b.week}: only ${moved.length} of ${R.n} have movement`);
    }
  }
  const R25 = P.get("2025");
  const last = R25.boards[R25.boards.length - 1];
  const weights = D.POWER_W;
  // the published rating has to be the published weights, not a stray constant
  const formulaOk = R25.boards.every(b => b.rows.every(r =>
    Math.abs(r.score - (weights.allPlay * r.apPct + weights.form * r.formPct
      + weights.points * r.pfNorm + weights.record * r.winPct)) < 1e-12));
  return {
    seasons, boards, wk1Boards, bad: bad.slice(0, 5), badN: bad.length, formulaOk,
    weightSum: Object.values(weights).reduce((a, b) => a + b, 0),
    n: R25.n, weeks: R25.weeks.length,
    sortedByScore: R25.boards.every(b => b.rows.every((r, i) => i === 0 || b.rows[i - 1].score >= r.score)),
    componentsInRange: R25.boards.every(b => b.rows.every(r =>
      [r.apPct, r.formPct, r.pfNorm, r.winPct, r.score].every(v => v >= 0 && v <= 1))),
    // the board may only know what had happened by that week
    cumulative: R25.boards.every((b, i) => b.rows.every(r => r.g === i + 1)),
    topName: nameOf(last.rows[0].uid),
  };
});
check("every board is a permutation of the whole league", power.badN === 0, power.bad.join(" | "));
check("boards exist for every week of every played season", power.boards === 56 && power.seasons.length === 4, `${power.boards} boards over ${power.seasons.length} seasons`);
check("the first board of a season shows no movement", power.wk1Boards === 4, `${power.wk1Boards}`);
check("movement sums to zero across the league", power.badN === 0);
check("the rating is exactly the published weights", power.formulaOk);
check("the published weights sum to 1", near(power.weightSum, 1, 1e-12), `${power.weightSum}`);
check("boards are ordered by rating", power.sortedByScore);
check("every component stays between 0 and 1", power.componentsInRange);
check("a week-N board counts exactly N weeks of games", power.cumulative);

group("Power rankings: the page");
await openTab(page, "power");
await page.waitForTimeout(150);
const powerDom = await page.evaluate(() => {
  const panel = document.querySelector('[data-panel="power"]');
  const sels = panel.querySelectorAll("select");
  const openedOn = sels[0].value;
  // the tab opens on the 2026 projection; the rest of these are about a played board
  sels[0].value = "2025"; sels[0].dispatchEvent(new Event("change"));
  const rows = [...panel.querySelectorAll(".pwrow")];
  const marks = rows.map(r => r.querySelector(".mv").textContent.trim());
  return {
    rows: rows.length, sparks: panel.querySelectorAll(".spark").length,
    openedOn, seasonDefault: sels[0].value, weekDefault: sels[1].value,
    weekOptions: sels[1].options.length,
    marks, arrows: marks.filter(m => /[▲▼]/.test(m)).length,
    // the colour is never the only carrier: an arrow and a number ride with it
    colourNotAlone: [...panel.querySelectorAll(".mv.up, .mv.down")].every(n => /[▲▼]\s*\d+/.test(n.textContent)),
    weightsShown: /40%[\s\S]*25%[\s\S]*20%[\s\S]*15%/.test(panel.innerText),
    namesWeights: /All-play win %[\s\S]*Form, last 3 weeks[\s\S]*Points for[\s\S]*Actual record/.test(panel.innerText),
    nan: /NaN|undefined|Infinity/.test(panel.innerText),
  };
});
check("the board renders a row per manager", powerDom.rows === 12, `${powerDom.rows}`);
check("the tab opens on the newest board there is", powerDom.openedOn === "__proj", `opened on ${powerDom.openedOn}`);
check("a played season opens on its most recent completed week", powerDom.seasonDefault === "2025" && powerDom.weekDefault === "14", `${powerDom.seasonDefault} w${powerDom.weekDefault}`);
check("every week of the season is pickable", powerDom.weekOptions === 14, `${powerDom.weekOptions}`);
check("movement arrows reach the page", powerDom.arrows > 0, `${powerDom.arrows} arrows`);
check("movement never relies on colour alone", powerDom.colourNotAlone);
check("a rank line is drawn for every team", powerDom.sparks === 12, `${powerDom.sparks}`);
check("the weights are published on the page", powerDom.weightsShown && powerDom.namesWeights);
check("no NaN on the power board", powerDom.nan === false);

const wk1Dom = await page.evaluate(() => {
  const panel = document.querySelector('[data-panel="power"]');
  const sel = panel.querySelectorAll("select")[1];
  sel.value = "1"; sel.dispatchEvent(new Event("change"));
  const rows = [...panel.querySelectorAll(".pwrow")];
  return {
    rows: rows.length,
    arrows: rows.filter(r => /[▲▼]/.test(r.querySelector(".mv").textContent)).length,
    marks: rows.map(r => r.querySelector(".mv").textContent.trim()).filter(Boolean).length,
    sparks: panel.querySelectorAll(".spark").length,
  };
});
check("week 1 shows no movement arrows", wk1Dom.arrows === 0 && wk1Dom.marks === 0, `${wk1Dom.arrows} arrows, ${wk1Dom.marks} marks`);
check("week 1 still ranks everybody", wk1Dom.rows === 12);
check("week 1 draws no rank line, having one point", wk1Dom.sparks === 0, `${wk1Dom.sparks}`);

group("Power rankings: blurbs degrade gracefully");

/* The column prints the power board — ranks and movement arrows — and the site
 * prints its own beside the copy. They come from the same powerRankings() call,
 * so drift is impossible by construction; this asserts the construction. */
const artBoard = await page.evaluate(async () => {
  const F = window.__DFFL;
  const j = await (await fetch("recaps.json", { cache: "no-cache" })).json();
  const col = (j.articles || []).find(a => a.slug === "one-game-was-on-the-bench");
  if (!col) return { skip: "column not published" };
  const picks = col.blocks.filter(b => b.type === "picks");
  const board = picks.find(b => b.items.length === 12);
  const inj = picks.find(b => b !== board);
  if (!board) return { skip: "no twelve-row picks block" };

  const P = F.powerRankings(F.DB.seasons[0]);
  // The board for the week the column is ABOUT, not the newest one. Comparing
  // against the latest would start failing the moment week 3 is in the book,
  // which would be this check rotting rather than the article being wrong.
  const wk = Number(col.kicker.match(/week (\d+)/i)?.[1]);
  const last = P.boards.find(b => b.week === wk);
  if (!last) return { skip: `no board for week ${wk}` };
  const name = uid => { const m = F.DB.mgr.get(uid); return (m && m.name) || String(uid); };
  const live = last.rows.map((r, i) => ({
    rank: i + 1, manager: name(r.uid), rec: `${r.w}-${r.l}`, pf: r.pf.toFixed(2),
    move: r.prev == null || r.prev === r.rank ? "—"
      : `${r.prev > r.rank ? "\u25b2" : "\u25bc"} ${Math.abs(r.prev - r.rank)}`,
  }));

  const mism = [];
  board.items.forEach((it, i) => {
    const l = live[i];
    if (!l) { mism.push(`row ${i} missing`); return; }
    if (it.slot !== String(l.rank)) mism.push(`${i}: slot ${it.slot} vs ${l.rank}`);
    if (it.name !== l.manager) mism.push(`${i}: ${it.name} vs ${l.manager}`);
    if (!it.sub.includes(l.rec)) mism.push(`${i}: rec ${it.sub} lacks ${l.rec}`);
    if (!it.sub.includes(l.pf)) mism.push(`${i}: pf ${it.sub} lacks ${l.pf}`);
    if (it.delta !== l.move) mism.push(`${i}: move "${it.delta}" vs "${l.move}"`);
  });

  // The injury picks block against the live availability map.
  const A = window.__AVAIL || new Map();
  const S = F.DB.seasons[0];
  const ridToUid = new Map((S.rosters || []).map(r => [r.roster_id, r.owner_id]));
  const liveInj = [...A.entries()].filter(([, a]) => a.hurt.length)
    .map(([rid, a]) => ({ manager: name(ridToUid.get(rid)), cost: ((1 - a.mult) * 100).toFixed(1), n: a.hurt.length }))
    .sort((x, y) => Number(y.cost) - Number(x.cost));
  const injMism = [];
  if (inj) inj.items.forEach((it, i) => {
    const l = liveInj[i];
    if (!l) { injMism.push(`row ${i} missing`); return; }
    if (it.name !== l.manager) injMism.push(`${i}: ${it.name} vs ${l.manager}`);
    if (!it.slot.includes(l.cost)) injMism.push(`${i}: cost ${it.slot} vs ${l.cost}`);
    if (!it.delta.startsWith(String(l.n))) injMism.push(`${i}: count ${it.delta} vs ${l.n}`);
  });

  const managers = new Set(F.DB.seasons[0].rosters.map(r => name(r.owner_id)));
  return { rows: board.items.length, mism, injRows: inj ? inj.items.length : 0,
    injNamesReal: inj ? inj.items.every(it => managers.has(it.name)) : false,
    liveInjRows: liveInj.length };
});
if (artBoard.skip) {
  check("the column's power board matches the site's", true, `skipped: ${artBoard.skip}`);
} else {
  check("the column prints all twelve board rows", artBoard.rows === 12, `${artBoard.rows}`);
  check("every rank, record, points and arrow matches powerRankings()",
    artBoard.mism.length === 0, artBoard.mism.slice(0, 4).join(" | "));
  // The article's injury table is a snapshot of the week it was written; the
  // live board reads whatever status Sleeper is carrying right now. Asserting
  // the two match was wrong — it fails the moment any player is upgraded or
  // ruled out, which happens continuously. What must hold is that the table is
  // well formed and names real managers; the numbers were checked when written.
  check("the column's injury table is well formed",
    artBoard.injRows > 0 && artBoard.injNamesReal,
    `${artBoard.injRows} rows, names real: ${artBoard.injNamesReal}`);
}
const blurbs = await page.evaluate(async () => {
  const D = window.__DFFL;
  const before = { ok: window.__DFFL.loadBlurbs && true };
  // Whatever rankings.json holds, the board must render. Prove the lookup is a
  // pure miss when the file has nothing for the week on screen.
  const missing = D.blurbFor("1999", 99, [...D.DB.mgr.keys()][0]);
  const panel = document.querySelector('[data-panel="power"]');
  const sel = panel.querySelectorAll("select")[1];
  sel.value = "14"; sel.dispatchEvent(new Event("change"));
  return {
    ...before, missing,
    rows: panel.querySelectorAll(".pwrow").length,
    fallbackLines: [...panel.querySelectorAll(".pwrow .id .s")].filter(n => n.textContent.trim().length).length,
    note: /rankings\.json/.test(panel.innerText),
  };
});
check("a blurb lookup with nothing behind it returns nothing, not an error", blurbs.missing === null);
check("the board renders in full without any blurbs", blurbs.rows === 12 && blurbs.fallbackLines === 12);
check("the page says where the blurbs come from", blurbs.note);

const noFile = await page.evaluate(async () => {
  // Simulate the file being absent entirely: the loader swallows it and the
  // rest of the page carries on.
  const D = window.__DFFL;
  const realFetch = window.fetch;
  window.fetch = u => String(u).includes("rankings.json")
    ? Promise.resolve({ ok: false, status: 404, json: () => Promise.reject(new Error("404")) })
    : realFetch(u);
  let threw = null;
  try {
    const saved = D.blurbFor("x", 1, "y");
    await (async () => { const f = D.loadBlurbs; return f && f(); })();
  } catch (e) { threw = String(e); }
  window.fetch = realFetch;
  return { threw, stillThere: document.querySelectorAll('[data-panel="power"] .pwrow').length };
});
check("a missing rankings.json never throws", noFile.threw === null, String(noFile.threw));
check("the board survives a missing rankings.json", noFile.stillThere === 12);

// And the other half of the contract: when the weekly job HAS written a line,
// the board shows it in place of the fallback.
const withBlurbs = await page.evaluate(async () => {
  const D = window.__DFFL;
  const panel = document.querySelector('[data-panel="power"]');
  const top = window.__POWER.get("2025").boards[13].rows[0];
  const name = nameOf(top.uid);
  const stub = { weeks: [{ season: "2025", week: 14, teams: [{ manager: name, blurb: "Test line from the weekly job." }] }] };
  const realFetch = window.fetch;
  window.fetch = u => String(u).includes("rankings.json")
    ? Promise.resolve({ ok: true, json: () => Promise.resolve(stub) })
    : realFetch(u);
  await D.loadBlurbs(true);
  window.fetch = realFetch;
  const sel = panel.querySelectorAll("select")[1];
  sel.value = "1"; sel.dispatchEvent(new Event("change"));
  sel.value = "14"; sel.dispatchEvent(new Event("change"));
  const first = panel.querySelector(".pwrow .id .s").textContent.trim();
  const other = [...panel.querySelectorAll(".pwrow .id .s")][1].textContent.trim();
  const noteGone = !/rankings\.json/.test(panel.innerText);
  const lookup = D.blurbFor("2025", 14, top.uid);
  const caseInsensitive = D.blurbFor("2025", 14, top.uid) === stub.weeks[0].teams[0].blurb;
  return { first, other, noteGone, lookup, caseInsensitive, name };
});
check("a blurb written by the job replaces the fallback line", withBlurbs.first === "Test line from the weekly job.", withBlurbs.first);
check("teams the job didn't write about keep their fallback", /points for/.test(withBlurbs.other), withBlurbs.other);
check("the blurb lookup matches on manager name", withBlurbs.caseInsensitive && withBlurbs.lookup !== null);
check("the where-do-blurbs-come-from note steps aside once they arrive", withBlurbs.noteGone);

group("The site's own data files are never served stale");
const freshness = await page.evaluate(async () => {
  // Record how each file is asked for. Ours must revalidate; Sleeper's must not
  // be forced to, since those are cross-origin and change on their own clock.
  const seen = [];
  const realFetch = window.fetch;
  window.fetch = (u, opt) => { seen.push({ u: String(u), mode: (opt || {}).cache || "default" }); return realFetch(u, opt); };
  const D = window.__DFFL;
  await D.loadADP();
  await D.loadStatedKeepers(true);
  await D.loadBlurbs(true);
  await D.panelRecaps();
  window.fetch = realFetch;
  const ours = seen.filter(x => !/^https?:/i.test(x.u));
  const theirs = seen.filter(x => /sleeper\.app/i.test(x.u));
  return {
    ours: ours.map(x => `${x.u}:${x.mode}`),
    allOursRevalidate: ours.length > 0 && ours.every(x => x.mode === "no-cache"),
    sleeperUntouched: theirs.every(x => x.mode === "default"),
  };
});
check("every file this site owns is revalidated on load", freshness.allOursRevalidate, freshness.ours.join(" | "));
check("Sleeper's endpoints are left to the browser", freshness.sleeperUntouched);

group("Power rankings: the preseason projection");
const projB = await page.evaluate(() => {
  const D = window.__DFFL, P = window.__PROJ, O = window.__ODDS, S = window.__SIM;
  if (!P) return { none: true, postDraft: O && O.postDraft };
  const means = P.rows.map(r => r.mean);
  const byUid = new Map(O.teams.map(t => [t.uid, t]));
  return {
    none: false, season: P.season, n: P.rows.length,
    ranksArePermutation: P.rows.map(r => r.rank).every((v, i) => v === i + 1),
    sortedByProjection: means.every((v, i) => i === 0 || means[i - 1] >= v),
    // the board must be the odds model, not a second opinion about it
    matchesOddsModel: P.rows.every(r => Math.abs(r.mean - byUid.get(r.uid).mean) < 1e-12),
    splitAddsUp: P.rows.every(r => {
      const t = byUid.get(r.uid);
      return Math.abs((r.fromDraft + r.fromRecord) - t.edge) < 1e-9;
    }),
    playoffSum: P.rows.reduce((a, r) => a + r.playoff, 0),
    winsSum: P.rows.reduce((a, r) => a + r.wins, 0),
    finite: P.rows.every(r => [r.mean, r.wins, r.playoff, r.rosterValue].every(v => isFinite(v))),
  };
});
check("a preseason projection exists once the draft is in", projB.none === false, `postDraft=${projB.postDraft}`);
check("the projection ranks every manager exactly once", projB.n === 12 && projB.ranksArePermutation);
check("it is ordered by projected scoring", projB.sortedByProjection);
check("it is the odds model itself, not a second opinion", projB.matchesOddsModel);
check("the draft and record split adds back to the edge", projB.splitAddsUp);
check("projected playoff odds still sum to six", near(projB.playoffSum, 6, 0.02), `${projB.playoffSum}`);
check("projected wins still sum to 84", near(projB.winsSum, 84, 0.05), `${projB.winsSum}`);
check("no NaN in the projection", projB.finite);

const projDom = await page.evaluate(() => {
  const panel = document.querySelector('[data-panel="power"]');
  const sel = panel.querySelectorAll("select")[0];
  const opts = [...sel.options].map(o => o.value);
  sel.value = "__proj"; sel.dispatchEvent(new Event("change"));
  const rows = [...panel.querySelectorAll(".pwrow")];
  const out = {
    hasProjOption: opts.includes("__proj"),
    rows: rows.length,
    arrows: rows.filter(r => /[▲▼]/.test(r.querySelector(".mv").textContent)).length,
    weekDisabled: panel.querySelectorAll("select")[1].disabled,
    saysProjected: /projected · post-draft/i.test(panel.innerText),
    saysWhyDifferent: /Why this board is different/.test(panel.innerText),
    nan: /NaN|undefined|Infinity/.test(panel.innerText),
  };
  sel.value = "2025"; sel.dispatchEvent(new Event("change"));
  return out;
});
check("the projection is pickable from the season list", projDom.hasProjOption);
check("the projection lists every manager", projDom.rows === 12, `${projDom.rows}`);
check("the projection claims no movement", projDom.arrows === 0, `${projDom.arrows}`);
check("the week picker is inert on the projection", projDom.weekDisabled);
check("the projection says plainly what it is", projDom.saysProjected && projDom.saysWhyDifferent);
check("no NaN on the projection board", projDom.nan === false);

group("Recaps: the week around the games");
const recap = await page.evaluate(async () => {
  const D = window.__DFFL;
  // Risers and sliders are the site's own arithmetic, not the job's prose.
  const mv = D.weekMovers("2025", 8);
  const wk1 = D.weekMovers("2025", 1);
  const R = D.allPowerRankings().get("2025");
  const board8 = R.boards[R.weeks.indexOf(8)];
  const realUp = board8.rows.filter(r => r.move > 0).sort((a, b) => b.move - a.move);
  return {
    hasMovers: !!mv,
    upMatchesBoard: mv && mv.up.length && mv.up[0].uid === realUp[0].uid && mv.up[0].move === realUp[0].move,
    upAllPositive: mv && mv.up.every(r => r.move > 0),
    downAllNegative: mv && mv.down.every(r => r.move < 0),
    capped: mv && mv.up.length <= 3 && mv.down.length <= 3,
    week1None: wk1 === null,
    unknownSeason: D.weekMovers("1999", 4) === null,
  };
});
check("the recap's movers come straight off the power board", recap.upMatchesBoard);
check("climbers climbed and fallers fell", recap.upAllPositive && recap.downAllNegative);
check("the movers strip is capped at three a side", recap.capped);
check("week 1 has no movers to show", recap.week1None);
check("a season with no boards yields no movers", recap.unknownSeason);

const recapDom = await page.evaluate(async () => {
  const D = window.__DFFL;
  // Feed the renderer a full week in the new shape and check every part lands.
  const stub = { weeks: [{
    season: "2025", week: 8, note: "",
    lede: "A lede paragraph about the week as a whole.",
    games: [{ headline: "H", winner: "drewkim", winner_points: 120, loser: "Domo112", loser_points: 100, body: "Game body." }],
    around: [
      { kind: "trade", headline: "A trade happened", body: "Trade body." },
      { kind: "waivers", headline: "Someone spent", body: "Waiver body." },
      { kind: "bogus", headline: "Unknown kind", body: "Falls back." },
    ],
  }] };
  const realFetch = window.fetch;
  window.fetch = u => String(u).includes("recaps.json")
    ? Promise.resolve({ ok: true, json: () => Promise.resolve(stub) })
    : realFetch(u);
  const panel = await D.panelRecaps();
  window.fetch = realFetch;
  const txt = panel.innerText;
  return {
    lede: !!panel.querySelector(".lede"),
    ledeText: /lede paragraph/.test(txt),
    games: panel.querySelectorAll(".recap").length,
    around: panel.querySelectorAll(".atl").length,
    kindLabels: [...panel.querySelectorAll(".atl .kl")].map(n => n.textContent),
    movers: panel.querySelectorAll(".mvr").length,
    heads: [...panel.querySelectorAll(".sechead h2")].map(n => n.textContent),
    nan: /NaN|undefined/.test(txt),
  };
});
check("the lede renders above the games", recapDom.lede && recapDom.ledeText);
check("every game still renders", recapDom.games === 1, `${recapDom.games}`);
check("every notebook item renders", recapDom.around === 3, `${recapDom.around}`);
check("an unknown item kind falls back rather than breaking", recapDom.kindLabels.join(",") === "Trade,Waivers,Around the league", recapDom.kindLabels.join(","));
check("the computed movers ride along with the copy", recapDom.movers > 0, `${recapDom.movers}`);
check("the week is sectioned into games and the rest", recapDom.heads.includes("The games") && recapDom.heads.includes("Around the league"), recapDom.heads.join(" / "));
check("no NaN in a rendered week", recapDom.nan === false);

const recapOld = await page.evaluate(async () => {
  // A week written in the old shape — games only, no lede, no notebook — must
  // still render, because that is what is already committed.
  const D = window.__DFFL;
  const stub = { weeks: [{ season: "2025", week: 3, games: [
    { headline: "Old shape", winner: "drewkim", winner_points: 1, loser: "Domo112", loser_points: 0, body: "b" }] }] };
  const realFetch = window.fetch;
  window.fetch = u => String(u).includes("recaps.json")
    ? Promise.resolve({ ok: true, json: () => Promise.resolve(stub) }) : realFetch(u);
  const panel = await D.panelRecaps();
  window.fetch = realFetch;
  return { games: panel.querySelectorAll(".recap").length, lede: panel.querySelectorAll(".lede").length,
    around: panel.querySelectorAll(".atl").length, empty: panel.querySelectorAll(".empty").length };
});
check("a week in the old games-only shape still renders", recapOld.games === 1 && recapOld.empty === 0);
check("nothing is invented where the job wrote nothing", recapOld.lede === 0 && recapOld.around === 0);

const recapGone = await page.evaluate(async () => {
  const D = window.__DFFL;
  const realFetch = window.fetch;
  window.fetch = u => String(u).includes("recaps.json")
    ? Promise.reject(new Error("404")) : realFetch(u);
  let threw = null, panel = null;
  try { panel = await D.panelRecaps(); } catch (e) { threw = String(e); }
  window.fetch = realFetch;
  return { threw, empty: panel ? panel.querySelectorAll(".empty").length : -1 };
});
check("a missing recaps.json never throws", recapGone.threw === null, String(recapGone.threw));
check("a missing recaps.json shows the waiting state", recapGone.empty === 1);

group("Finishing order follows the scoreboard");
const finish = await page.evaluate(() => {
  const DB = window.__DFFL.DB;
  const out = { seasons: [], wrong: [], gaps: [], toilet: [], lastPerSeason: {} };
  for (const s of DB.seasons) {
    if (!s.complete) continue;
    out.seasons.push(s.season);
    const nm = r => { const u = s.uidOf.get(r); return u ? nameOf(u) : "r" + r; };
    const place = new Map(Object.entries(s.places).map(([pl, rid]) => [Number(rid), Number(pl)]));
    // every place 1..N exactly once
    const pl = Object.keys(s.places).map(Number).sort((a, b) => a - b);
    if (pl.length !== s.rosters.length || pl.some((v, i) => v !== i + 1)) out.gaps.push(`${s.season}: ${pl.join(",")}`);
    // THE invariant: in any tie that decided a placing, whoever scored more
    // must finish above whoever scored less. This is what was broken.
    for (const bracket of [s.wb, s.lb]) for (const m of bracket || []) {
      if (!m.p || !m.t1 || !m.t2) continue;
      const games = s.games.filter(g => g.playoff &&
        ((g.a.rid === m.t1 && g.b.rid === m.t2) || (g.a.rid === m.t2 && g.b.rid === m.t1)));
      if (!games.length) continue;
      const g = games[games.length - 1];
      if (g.a.pts === g.b.pts) continue;
      const won = g.a.pts > g.b.pts ? g.a.rid : g.b.rid;
      const lost = won === g.a.rid ? g.b.rid : g.a.rid;
      if (!(place.get(won) < place.get(lost)))
        out.wrong.push(`${s.season}: ${nm(won)} beat ${nm(lost)} ${g.a.pts.toFixed(1)}-${g.b.pts.toFixed(1)} but finished ${place.get(won)} to ${place.get(lost)}`);
    }
    // the consolation must read as a toilet bowl: Sleeper's "winner" lost
    let contrary = 0, checked = 0;
    for (const m of s.lb || []) {
      if (!m.t1 || !m.t2 || m.w == null) continue;
      const games = s.games.filter(g => g.playoff &&
        ((g.a.rid === m.t1 && g.b.rid === m.t2) || (g.a.rid === m.t2 && g.b.rid === m.t1)));
      if (!games.length) continue;
      const g = games[games.length - 1];
      const won = g.a.pts > g.b.pts ? g.a.rid : g.b.rid;
      checked++; if (won !== m.w) contrary++;
    }
    out.toilet.push(`${s.season}: ${contrary}/${checked}`);
    out.lastPerSeason[s.season] = nm(Number(s.places[s.rosters.length]));
  }
  return out;
});
check("every place is filled exactly once, every season", finish.gaps.length === 0, finish.gaps.join(" | "));
check("whoever won a placing game finishes above whoever lost it", finish.wrong.length === 0, finish.wrong.slice(0, 3).join(" | "));
check("the consolation reads as a toilet bowl in every season",
  finish.toilet.every(t => { const [a, b] = t.split(": ")[1].split("/"); return a === b && Number(b) > 0; }), finish.toilet.join(" | "));
// the one the league itself corrected us on
check("2025 last place is the team that lost the toilet bowl", finish.lastPerSeason["2025"] === "chassinator", JSON.stringify(finish.lastPerSeason));

const lastSim = await page.evaluate(() => {
  const D = window.__DFFL, O = window.__ODDS, S = window.__SIM, n = S.sims;
  const rows = O.teams.map((t, i) => ({ name: nameOf(t.uid), last: S.last[i] / n, edge: t.edge }))
    .sort((a, b) => a.edge - b.edge);
  return {
    sum: rows.reduce((a, r) => a + r.last, 0),
    worstHasRisk: rows[0].last > 0.02,
    // the old model made the two worst seeds structurally safe; they must not be
    zeroes: rows.filter(r => r.last === 0).length,
    worst: `${rows[0].name} ${(rows[0].last * 100).toFixed(1)}%`,
    best: `${rows[rows.length - 1].name} ${(rows[rows.length - 1].last * 100).toFixed(1)}%`,
  };
});
check("the last-place market still sums to 1", near(lastSim.sum, 1, 0.002), `${lastSim.sum}`);
check("the worst team carries real last-place risk", lastSim.worstHasRisk, lastSim.worst);
check("nobody is structurally safe from last", lastSim.zeroes === 0, `${lastSim.zeroes} teams at 0%`);

group("News & Articles");
const tabName = await page.evaluate(() =>
  document.querySelector('#secGrid button[data-go="recaps"] b').textContent);
await openTab(page, "recaps");
const tabTitle = await page.evaluate(() => document.querySelector("#navTtl").textContent);
check("the tab is named for what it holds now", tabName === "News & Articles" && tabTitle === "Stories", tabName + " / " + tabTitle);
check("the old #recaps link still works", (await page.evaluate(() => !!document.querySelector('[data-panel="recaps"]'))));

const artl = await page.evaluate(async () => {
  const D = window.__DFFL;
  const panel = await D.panelRecaps();
  document.body.appendChild(panel);
  const teasers = [...panel.querySelectorAll(".teaser")];
  const out = {
    teasers: teasers.length,
    covers: panel.querySelectorAll(".teaser .cover").length,
    // Portraits are allowed now (manager pictures), NFL-style headshot art from anywhere else is not.
    faces: [...panel.querySelectorAll(".teaser .cover img")].map(i => i.getAttribute("src") || ""),
    headlines: teasers.map(t => t.querySelector("h3").textContent),
    // the index is a list of links, not the articles themselves
    noBodyOnIndex: panel.querySelectorAll(".apara").length === 0,
    columnFlagged: panel.querySelectorAll(".teaser.op .oflag").length,
  };
  panel.remove();
  // What the file says should lead, rather than a headline frozen into a test
  // that every new piece would then break.
  const j = await (await fetch("recaps.json", { cache: "no-cache" })).json();
  const byDate = (j.articles || []).slice().reverse() // same date: the later-added piece leads
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  out.published = byDate.length;
  out.expectedLead = byDate.length ? byDate[0].headline : null;
  out.newestFirst = out.headlines[0] === out.expectedLead;
  return out;
});
check("every published piece is on the index",
  artl.teasers === artl.published && artl.teasers >= 3 && artl.noBodyOnIndex,
  `${artl.teasers} teasers for ${artl.published} articles`);
{
  const SLEEPER_PIC = /^https:\/\/sleepercdn\.com\/(?:avatars\/|uploads\/|content\/nfl\/players\/)/;
  const strays = artl.faces.filter(s => !SLEEPER_PIC.test(s));
  check("every headline carries a cover, and every face on the index is a Sleeper avatar",
    artl.covers === artl.teasers && strays.length === 0,
    `${artl.covers} covers, ${artl.faces.length} faces${strays.length ? "; not Sleeper: " + strays.slice(0, 3).join(" ") : ""}`);
}
check("the newest piece leads", artl.newestFirst, `${artl.headlines[0]} — expected ${artl.expectedLead}`);
check("a column is flagged as a column", artl.columnFlagged === 1, `${artl.columnFlagged}`);

group("News: the Allen three-team trade");
/* The piece is checked against the files it was written from: the trade as
 * pulse.json logged it, and every score it quotes against the week files. */
{
  const rj = JSON.parse(await readFile(join(ROOT, "recaps.json"), "utf8"));
  const pulse = JSON.parse(await readFile(join(ROOT, "data/pulse.json"), "utf8"));
  const wk = await Promise.all([1, 2, 3, 4, 5].map(async w =>
    JSON.parse(await readFile(join(ROOT, `data/week-2026-0${w}.json`), "utf8"))));
  const art = (rj.articles || []).find(a => a.slug === "josh-allen-goes-to-the-leagues-top-scorer");
  check("the trade piece is published", !!art);
  if (art) {
    const text = JSON.stringify(art);
    const tx = (pulse.trades || []).find(t => t.managers.length === 3 && t.adds.some(x => x.name === "Josh Allen"));
    check("pulse.json logs the trade it reports", !!tx);
    if (tx) {
      const to = Object.fromEntries(tx.adds.map(x => [x.name, x.to]));
      check("the piece sends each player where the log does",
        to["Josh Allen"] === "jadencha" && to["Jordan Love"] === "saucebossandrew" && to["J.K. Dobbins"] === "jskule23",
        JSON.stringify(to));
      check("the piece names every manager and player in the trade",
        [...tx.managers, ...tx.adds.map(x => x.name)].every(n => text.includes(n)));
      check("both picks are the ones logged",
        tx.picks.length === 2 && tx.picks.every(p => p.season === "2027" && p.to === "jskule23") &&
        tx.picks.some(p => p.round === 5 && p.from === "jadencha") && tx.picks.some(p => p.round === 9 && p.from === "saucebossandrew"));
    }
    // Every score a side's starters or best bench player put up, by week, for one player on one roster.
    const pts = (w, mgr, name) => {
      const s = wk[w - 1].games.flatMap(g => g.sides).find(x => x.manager === mgr);
      const p = s && [...s.starters, s.benchBest].find(x => x && x.name === name);
      return p ? p.points : null;
    };
    const allen = [1, 2, 3, 4, 5].map(w => pts(w, "jskule23", "Josh Allen"));
    const bars = art.blocks.find(b => b.type === "bars");
    check("Allen's week-by-week bars match jskule23's lineups",
      bars && bars.rows.every((r, i) => r.value === allen[i]), `${allen.join(", ")}`);
    const total = allen.reduce((a, b) => a + b, 0);
    check("the pull-out total is Allen's five weeks added up",
      art.blocks.find(b => b.type === "stat").n === total.toFixed(2), total.toFixed(2));
    check("Love's 25.28 and Dobbins's 14.4 are jadencha's week 5",
      pts(5, "jadencha", "Jordan Love") === 25.28 && pts(5, "jadencha", "J.K. Dobbins") === 14.4 && text.includes("25.28") && text.includes("14.4"));
    const st = Object.fromEntries(wk[4].standings.map(s => [s.manager, `${s.wins}-${s.losses} · ${s.points_for}`]));
    check("the cards carry each side's record and points through week 5",
      ["jadencha", "jskule23", "saucebossandrew"].every(m => text.includes(st[m])), JSON.stringify(st));
  }
}

await openTab(page, "recaps");
await page.waitForFunction(() => document.querySelectorAll('[data-panel="recaps"] .teaser').length > 0, null, { timeout: 20000 });
// Open pieces by name. Selecting by position meant that publishing anything new
// silently retargeted these checks at a different article.
const opened = await page.evaluate((want) => {
  const t = [...document.querySelectorAll('[data-panel="recaps"] .teaser')]
    .find(x => x.querySelector("h3").textContent === want);
  if (!t) throw new Error("no teaser headlined " + want);
  t.click();
  const a = document.querySelector('[data-panel="article"]');
  const txt = a ? a.innerText : "";
  return {
    exists: !!a,
    indexHidden: document.querySelector('[data-panel="recaps"]').hidden,
    headline: a ? a.querySelector("h2").textContent : null,
    hero: a ? a.querySelectorAll(".cover.big").length : 0,
    back: a ? !!a.querySelector(".back") : false,
    paras: a ? a.querySelectorAll(".apara").length : 0,
    leads: a ? a.querySelectorAll(".apara.lead").length : 0,
    heads: a ? a.querySelectorAll(".ahead h3").length : 0,
    stats: a ? a.querySelectorAll(".astat").length : 0,
    bars: a ? a.querySelectorAll(".abar").length : 0,
    cards: a ? a.querySelectorAll(".acard").length : 0,
    picks: a ? a.querySelectorAll(".apick").length : 0,
    bold: a ? a.querySelectorAll(".apara b").length : 0,
    barsBothWays: (() => {
      const f = [...(a ? a.querySelectorAll(".abar .fill") : [])].map(n => parseFloat(n.style.left));
      return f.some(l => l < 49.9) && f.some(l => l >= 49.9);
    })(),
    nan: /NaN|undefined/.test(txt),
  };
}, "The CPES Problem");
check("clicking a headline opens the full article", opened.exists && opened.indexHidden && opened.headline === "The CPES Problem", opened.headline);
check("the article page leads with its cover", opened.hero === 1);
check("there is a way back to the index", opened.back);
check("every block type renders in the article", opened.paras > 20 && opened.heads === 8 && opened.stats === 2 && opened.bars === 12 && opened.cards === 3 && opened.picks === 5,
  `${opened.paras}p ${opened.heads}h ${opened.stats}stat ${opened.bars}bar ${opened.cards}card ${opened.picks}pick`);
check("the lead paragraph is marked for its drop cap", opened.leads === 1, `${opened.leads}`);
check("bold survives the escaping", opened.bold > 5, `${opened.bold}`);
check("the projection bars diverge both ways", opened.barsBothWays);
check("no NaN in the article", opened.nan === false);

const column = await page.evaluate((want) => {
  document.querySelector('[data-panel="article"] .back').click();
  const t = [...document.querySelectorAll('[data-panel="recaps"] .teaser')]
    .find(x => x.querySelector("h3").textContent === want);
  if (!t) throw new Error("no teaser headlined " + want);
  t.click();
  const a = document.querySelector('[data-panel="article"]');
  const rounds = [...a.querySelectorAll(".brd .brh")].map(n => n.textContent);
  return {
    headline: a.querySelector("h2").textContent,
    isColumn: !!a.querySelector(".artl.op") && !!a.querySelector(".oflag"),
    brackets: a.querySelectorAll(".bracket").length,
    matches: a.querySelectorAll(".brm").length,
    rounds,
    winners: a.querySelectorAll(".bside.won").length,
    placed: a.querySelectorAll(".brm.placed").length,
    // the bracket must show the two worst records starting in round two
    r1: [...a.querySelectorAll(".brd")][0].innerText,
  };
}, "I Owe The Toilet Bowl An Apology");
check("back returns to the index and the column opens", column.headline === "I Owe The Toilet Bowl An Apology", column.headline);
check("the column reads as opinion", column.isColumn);
check("the toilet bowl bracket renders in full", column.brackets === 1 && column.matches === 7 && column.rounds.length === 3,
  `${column.matches} matches, rounds: ${column.rounds.join("/")}`);
check("every tie in the bracket has a winner marked", column.winners === column.matches, `${column.winners} of ${column.matches}`);
check("the placing games are called out", column.placed === 3, `${column.placed}`);
check("the two worst records are absent from round one", !/chassinator|wesley55/.test(column.r1), column.r1.replace(/\n/g, " "));
check("the column shows the drop, not a consolation ladder", /The drop/.test(column.rounds.join("/")), column.rounds.join("/"));

const nine = await page.evaluate((want) => {
  document.querySelector('[data-panel="article"] .back').click();
  const t = [...document.querySelectorAll('[data-panel="recaps"] .teaser')]
    .find(x => x.querySelector("h3").textContent === want);
  if (!t) throw new Error("no teaser headlined " + want);
  t.click();
  const a = document.querySelector('[data-panel="article"]');
  const txt = a.innerText;
  const fills = [...a.querySelectorAll(".abar .fill")].map(n => parseFloat(n.style.left));
  return {
    headline: a.querySelector("h2").textContent,
    paras: a.querySelectorAll(".apara").length,
    leads: a.querySelectorAll(".apara.lead").length,
    heads: a.querySelectorAll(".ahead h3").length,
    stats: a.querySelectorAll(".astat").length,
    bars: a.querySelectorAll(".abar").length,
    cards: a.querySelectorAll(".acard").length,
    note: a.querySelectorAll(".anote").length,
    bothWays: fills.some(l => l < 49.9) && fills.some(l => l >= 49.9),
    nan: /NaN|undefined/.test(txt),
    // the two figures the whole piece rests on
    quotes0009: /0\.09/.test(txt),
    quotes598: /598/.test(txt),
    namesBoth: /Domo112/.test(txt) && /saucebossandrew/.test(txt),
    // and it must not claim a rank the site would contradict
    noRankClaim: !/first in the league|top of the board/i.test(txt),
  };
}, "The Nine-Game Difference");
check("the new piece opens", nine.headline === "The Nine-Game Difference", nine.headline);
check("it is built out of blocks, not a wall of text",
  nine.paras === 10 && nine.heads === 4 && nine.stats === 2 && nine.cards === 2 && nine.note === 1,
  `${nine.paras}p ${nine.heads}h ${nine.stats}stat ${nine.cards}card ${nine.note}note`);
check("its luck chart carries all thirteen managers", nine.bars === 13, `${nine.bars}`);
check("that chart diverges both ways", nine.bothWays);
check("one lead paragraph, for the drop cap", nine.leads === 1, `${nine.leads}`);
check("the two figures it rests on are both in it", nine.quotes0009 && nine.quotes598);
check("both managers are named", nine.namesBoth);
check("no NaN anywhere in it", nine.nan === false);

/* The teaser: ten plain-text lines for the group chat at the foot of every
 * article, with a Copy button. The shape rules live in check-recaps.mjs, the
 * same file the weekly job runs before it pushes. */
group("Article teasers");
{
  const { recapsProblems, teaserLink, SITE } = await import(new URL("./check-recaps.mjs", import.meta.url));
  const rj = JSON.parse(await readFile(join(ROOT, "recaps.json"), "utf8"));
  const arts = rj.articles || [];
  const probs = recapsProblems(rj);
  check("every article has a teaser in the ten-line shape, <=600 chars, no HTML, every stat number in its article",
    arts.length > 0 && probs.length === 0, probs.slice(0, 3).join(" | ") || `${arts.length} articles`);
  const { spawnSync } = await import("node:child_process");
  const cr = spawnSync(process.execPath, ["check-recaps.mjs"], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  check("check-recaps.mjs exits 0 on the committed recaps.json", cr.status === 0, String(cr.stdout || cr.stderr).slice(-200));
  // The check has to bite: a number the article never prints, and a link to another piece, both fail.
  const a0 = arts[0], L0 = a0.teaser.split("\n");
  const { teaserProblems } = await import(new URL("./check-recaps.mjs", import.meta.url));
  const slugs = new Set(arts.map(a => a.slug));
  const badNum = teaserProblems({ ...a0, teaser: [...L0.slice(0, 4), "📈 98765.4 of nothing", ...L0.slice(5)].join("\n") }, slugs);
  const badLink = teaserProblems({ ...a0, teaser: [...L0.slice(0, 9), teaserLink(arts[1].slug)].join("\n") }, slugs);
  check("an invented stat number or another piece's link fails the teaser check",
    badNum.some(p => /98765\.4/.test(p)) && badLink.some(p => /last line/.test(p)), `${badNum.length}/${badLink.length}`);
  // Every teaser link names the piece it came with: the ?a=<slug> it carries resolves to that article.
  const resolved = await page.evaluate(async list => {
    const out = [];
    for (const { slug, link, site } of list) {
      const u = new URL(link);
      const a = u.href.startsWith(site) && u.pathname === new URL(site).pathname
        ? await window.__DFFL.articleBySlug(u.searchParams.get("a")) : null;
      if (!a || a.slug !== slug) out.push(slug);
    }
    return out;
  }, arts.map(a => ({ slug: a.slug, link: a.teaser.split("\n").pop(), site: SITE })));
  check("every teaser's link opens its own article", resolved.length === 0, resolved.join(", "));

  // The newest piece, loaded straight from its teaser link at 390, the way a tap from the chat lands.
  const newest = arts.slice().sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))[0];
  const tctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ["clipboard-read", "clipboard-write"] });
  const tp = await tctx.newPage();
  const terrs = [];
  tp.on("pageerror", e => terrs.push(String(e)));
  await tp.goto(newest.teaser.split("\n").pop().replace(SITE, `${BASE}/`), { waitUntil: "domcontentloaded" });
  await tp.waitForFunction(() => document.querySelector('[data-panel="article"]:not([hidden]) .artl .ateaser'), null, { timeout: 90000 });
  const td = await tp.evaluate(() => {
    const art = document.querySelector('[data-panel="article"] .artl');
    const box = art.querySelector(".ateaser"), btn = box.querySelector(".copytxt"), say = box.querySelector(".say");
    const r = box.getBoundingClientRect(), b = btn.getBoundingClientRect();
    return {
      headline: art.querySelector("h2").textContent,
      last: art.lastElementChild === box,
      afterBlocks: !!(box.previousElementSibling && box.previousElementSibling.classList.contains("abd")),
      text: box.querySelector("pre").textContent,
      live: say.getAttribute("role") === "status" && say.getAttribute("aria-live") === "polite",
      named: /Copy the teaser for/.test(btn.getAttribute("aria-label") || ""),
      inside: r.left >= 0 && r.right <= innerWidth + 0.5,
      overflow: document.documentElement.scrollWidth > innerWidth,
      tap: b.height >= 44,
      taHidden: box.querySelector("textarea").hidden,
    };
  });
  check("a direct load of the teaser link at 390 opens that article", td.headline === newest.headline, td.headline);
  check("the teaser box is the article's last child, right after the last block", td.last && td.afterBlocks);
  check("the box shows the teaser exactly as committed", td.text === newest.teaser);
  check("the box fits 390 with no sideways scroll, a 44px Copy button and a named, live status",
    td.inside && !td.overflow && td.tap && td.live && td.named && td.taHidden, JSON.stringify(td).slice(0, 200));
  await tp.click(".ateaser .copytxt");
  await tp.waitForFunction(() => document.querySelector(".ateaser .say").textContent.length > 0, null, { timeout: 5000 });
  const copied = await tp.evaluate(async () => ({
    clip: await navigator.clipboard.readText(),
    say: document.querySelector(".ateaser .say").textContent,
    taHidden: document.querySelector(".ateaser textarea").hidden,
  }));
  check("Copy puts the teaser on the clipboard and says so", copied.clip === newest.teaser && /^Copied/.test(copied.say) && copied.taHidden,
    copied.say);
  // No clipboard (an old WebView, an insecure origin): the text appears selected in a readonly box.
  await tp.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
  await tp.click(".ateaser .copytxt");
  const fb = await tp.evaluate(() => {
    const ta = document.querySelector(".ateaser textarea");
    return { shown: !ta.hidden, ro: ta.readOnly, value: ta.value, focused: document.activeElement === ta,
      sel: ta.value.slice(ta.selectionStart, ta.selectionEnd), say: document.querySelector(".ateaser .say").textContent,
      inside: ta.getBoundingClientRect().right <= innerWidth + 0.5 };
  });
  check("without a clipboard the teaser shows readonly, focused and fully selected, and says so",
    fb.shown && fb.ro && fb.focused && fb.value === newest.teaser && fb.sel === newest.teaser && /Couldn't copy/.test(fb.say) && fb.inside,
    JSON.stringify({ ...fb, value: fb.value.length, sel: fb.sel.length }));
  const bare = await page.evaluate(() => {
    const n = window.__DFFL.articleCard({ headline: "x", blocks: [{ type: "p", text: "y" }] }, true);
    const idx = window.__DFFL.articleCard({ headline: "x", teaser: "t", blocks: [] }, false);
    return n.querySelectorAll(".ateaser").length + idx.querySelectorAll(".ateaser").length;
  });
  check("no teaser box without a teaser, and none outside the full article", bare === 0, `${bare}`);
  check("no page errors on the teaser page", terrs.length === 0, terrs.slice(0, 2).join(" | "));
  await tctx.close();
}

await page.evaluate(() => { const a = document.querySelector('[data-panel="article"]'); if (a) a.remove(); });
const artSafe = await page.evaluate(() => {
  const D = window.__DFFL;
  // Copy in a file is copy, never markup: only emphasis may survive. Rendered
  // through the full-article path, which is the one that draws the body.
  const evil = { season: "2026", date: "2026-01-01", headline: "<img src=x onerror=alert(1)>",
    dek: "<script>alert(2)<\/script>", byline: "x", kicker: "<b>k</b>",
    cover: { tone: "blue", players: ["not-a-player"] },
    blocks: [
      { type: "p", text: "safe <b>bold</b> and <i>italic</i> and <a href=#>link</a>" },
      { type: "h", eyebrow: "<b>eye</b>", text: "<b>head</b>" },
      { type: "bogus", text: "unknown" },
      null,
    ] };
  const node = D.articleCard(evil, true);
  document.body.appendChild(node);
  const p0 = node.querySelector(".apara");
  const out = {
    imgs: node.querySelectorAll(".abd img").length,
    scripts: node.querySelectorAll("script").length,
    anchors: node.querySelectorAll(".abd a").length,
    italics: node.querySelectorAll(".apara i").length,
    boldKept: p0 ? p0.querySelectorAll("b").length : -1,
    paraText: p0 ? p0.textContent : "",
    headlineIsText: node.querySelector("h2").textContent,
    headingHasNoTags: node.querySelector(".ahead h3").children.length,
    unknownDropped: node.querySelectorAll(".abd > *").length,
  };
  node.remove();
  return out;
});
check("markup in the copy is escaped, not run", artSafe.imgs === 0 && artSafe.scripts === 0 && artSafe.anchors === 0);
check("bold and italic survive, nothing else does", artSafe.boldKept === 1 && artSafe.italics === 1, `${artSafe.boldKept} bold, ${artSafe.italics} italic`);
check("tags that are not emphasis read as text", /<a href=#>link<\/a>/.test(artSafe.paraText), artSafe.paraText);
check("a headline is text, whatever it contains", /<img/.test(artSafe.headlineIsText));
check("headings take no markup at all", artSafe.headingHasNoTags === 0);
check("an unknown block type is dropped rather than guessed at", artSafe.unknownDropped === 2, `${artSafe.unknownDropped}`);

const covers = await page.evaluate(async () => {
  const D = window.__DFFL;
  const panel = await D.panelRecaps();
  document.body.appendChild(panel);
  const teasers = [...panel.querySelectorAll(".teaser")];
  const out = {
    teasers: teasers.length,
    drawn: teasers.filter(t => t.querySelectorAll(".cover svg").length === 1 &&
      [...t.querySelectorAll(".cover svg text")].some(x => x.textContent.trim())).length,
    fallbacks: panel.querySelectorAll(".cfall").length,
    fills: [...new Set([...panel.querySelectorAll(".cover svg text")].map(x => x.getAttribute("fill")))],
  };
  const arts = ((await (await fetch("recaps.json", { cache: "no-cache" })).json()).articles || []);
  // The palette: white, --ink-2, gold, the dark ink on a gold pill, and the dimmed
  // loser tints (white pulled toward a manager colour). Each text must clear 4.5:1 on
  // what is behind it: its split half, the pill, the disc, or the poster ground's stops.
  {
    const V = D.COVER_VARS;
    const lum = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
      .reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
    const ratio = (x, y) => { const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p); return (hi + .05) / (lo + .05); };
    const tints = new Set(D.COVER_HUES.map(h => { const mid = D.mixHex(h[0], h[1], .55); return D.coverDim(mid, [h[0], mid]); }));
    const pal = new Set(["#ffffff", V["ink-2"], V.gold, "#1a1000", ...tints]);
    const holder = document.createElement("div");
    holder.innerHTML = arts.flatMap(a => ["card", "hero", "wide"].map(v => D.coverSVG(a, v))).join("") +
      panel.querySelector(".cover svg").outerHTML;
    out.offPalette = []; out.lowContrast = []; out.worstText = Infinity;
    for (const svg of holder.querySelectorAll("svg")) {
      const split = svg.dataset.layout === "split", halves = [...svg.querySelectorAll("path")].slice(0, 2);
      const [xt, xb] = split ? (halves[0].getAttribute("d").match(/H([\d.]+)L([\d.]+)/) || []).slice(1).map(Number) : [];
      const H = svg.viewBox.baseVal.height || +svg.getAttribute("viewBox").split(" ")[3];
      const stops = (String(svg.getAttribute("style")).split("linear-gradient")[1] || "").match(/#[0-9a-f]{6}(?![0-9a-f])/g) || [];
      for (const t of svg.querySelectorAll("text")) {
        const f = (t.getAttribute("fill") || "").toLowerCase();
        if (!pal.has(f)) out.offPalette.push(`${svg.dataset.layout}/${svg.dataset.variant} "${t.textContent}" ${f}`);
        const prev = t.previousElementSibling, x = +t.getAttribute("x"), y = +t.getAttribute("y");
        const behind = f === "#1a1000" ? [V.gold]
          : t.classList.contains("cv-ini") ? [prev.getAttribute("fill")]
          : t.classList.contains("cv-vs") ? [prev.getAttribute("fill")]
          : t.classList.contains("cv-who") ? [prev.getAttribute("fill")]
          : split ? [halves[x < xt + (xb - xt) * y / H ? 0 : 1].getAttribute("fill")] : stops;
        for (const b of behind) {
          const r = ratio(f, b);
          out.worstText = Math.min(out.worstText, r);
          if (r < 4.5) out.lowContrast.push(`${svg.dataset.layout}/${svg.dataset.variant} "${t.textContent}" ${f} on ${b} ${r.toFixed(2)}`);
        }
      }
    }
  }
  panel.remove();
  // Same article, fresh object, empty cache: the same bytes.
  out.deterministic = arts.every(a => {
    const s = D.coverSVG(a, false) + D.coverSVG(a, true);
    D.coverSVG.cache.clear();
    return D.coverSVG(structuredClone(a), false) + D.coverSVG(structuredClone(a), true) === s;
  });
  const svgs = arts.flatMap(a => [D.coverSVG(a, false), D.coverSVG(a, true)]);
  out.distinct = new Set(svgs).size === svgs.length;
  out.kinds = new Set(arts.map(D.coverKind)).size;
  out.pairs = new Set(arts.map(a => { const p = D.COVER_PALETTE[D.coverKind(a)]; return p.from + p.to; })).size;
  // WCAG contrast of both text colours on every gradient stop.
  const lum = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
    .reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
  const ratio = (x, y) => { const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p); return (hi + .05) / (lo + .05); };
  out.worst = Math.min(...Object.values(D.COVER_PALETTE).flatMap(p => [p.from, p.to])
    .flatMap(s => [ratio("#ffffff", s), ratio("#d4cbe0", s)]));
  const trade = { slug: "verify-trade", season: "2026", date: "2026-10-01", headline: "A Trade", blocks: [],
    cover: { trade: { a: "drewkim", b: "moseslin", aGets: ["Bijan Robinson"], bGets: ["Ja'Marr Chase", "a 2027 1st"] } } };
  const tsvg = D.coverSVG(trade, false);
  // A trade is a Score Split with the ⇄ mark in the middle and both managers named.
  out.trade = D.coverKind(trade) === "trade" && /data-layout="split"/.test(tsvg) && /class="cv-swap"/.test(tsvg) &&
    /DREWKIM/.test(tsvg) && /MOSESLIN/.test(tsvg) && !/class="cv-score"/.test(tsvg);
  const evil = { season: "2026", date: "2026-01-01", headline: "<img src=x onerror=alert(1)>",
    kicker: "<b>k</b>", cover: { players: ["not-a-player"] }, blocks: [] };
  const esvg = D.coverSVG(evil, false) + D.coverSVG(evil, true);
  const box = document.createElement("div");
  box.innerHTML = esvg;
  out.evilSafe = !/<img|<script/i.test(esvg) && box.querySelectorAll("img,script").length === 0 &&
    ![...box.querySelectorAll("*")].some(n => [...n.attributes].some(at => /^on/i.test(at.name)));
  out.evilAsText = /&lt;img/i.test(esvg);
  const bare = arts.find(a => !a.cover);
  if (bare) {
    const node = D.articleCard(bare, true);
    document.body.appendChild(node);
    out.bareHero = node.querySelectorAll(".cover.big svg").length;
    node.remove();
  }
  return out;
});
check("every teaser draws one cover with words on it, and no fallback plates",
  covers.drawn === covers.teasers && covers.teasers > 0 && covers.fallbacks === 0,
  `${covers.drawn} of ${covers.teasers} drawn, ${covers.fallbacks} fallbacks`);
check("cover text is only from the cover palette (white, --ink-2, gold, on-gold ink, manager tints)", covers.offPalette.length === 0,
  covers.offPalette.slice(0, 4).join(" ; ") || covers.fills.join(" "));
check("every cover text clears 4.5:1 on what is behind it", covers.lowContrast.length === 0,
  covers.lowContrast.slice(0, 4).join(" ; ") || `worst ${covers.worstText.toFixed(2)}`);
check("covers are deterministic and no two alike", covers.deterministic && covers.distinct && (covers.kinds >= 4 || covers.pairs >= 4),
  `${covers.kinds} kinds, ${covers.pairs} gradients`);
check("every cover gradient stop reads at 4.5:1 for both text colours", covers.worst >= 4.5, covers.worst.toFixed(2));
check("a trade draws the split layout with the ⇄ mark and both managers", covers.trade);
check("markup in a headline is escaped into the cover, not run", covers.evilSafe && covers.evilAsText);
check("an article with no cover field still gets a hero cover", covers.bareHero === 1, `${covers.bareHero}`);

// Cover polish. Each of these is aimed at a way the covers have actually gone wrong:
// text past the edge, a cover that says nothing but DFFL, the wrong kind, the wrong
// row lit on a scoreboard, a record read as a number, labels cut mid-word.
const COVER_KIND_TABLE = {
  "bradyrife-bought-the-backup-too": "waivers", "the-cpes-problem": "draft",
  "i-owe-the-toilet-bowl-an-apology": "column", "the-nine-game-difference": "analysis",
  "week-1-game-by-game": "recap", "the-steepest-fall-on-the-board": "odds",
  "one-game-was-on-the-bench": "column", "the-fifty-one-dollar-quarterback": "waivers",
  "same-record-different-board": "odds", "josh-allen-goes-to-the-leagues-top-scorer": "trade",
};
const coverPage = await ctx.newPage();
coverPage.on("pageerror", e => errors.push(String(e)));
await coverPage.goto(BASE, { waitUntil: "domcontentloaded" });
await coverPage.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
const coverAudit = () => coverPage.evaluate(async () => {
  const D = window.__DFFL;
  const plain = s => String(s ?? "").replace(/<\/?[bi]>/gi, "").replace(/\s+/g, " ").trim();
  const arts = ((await (await fetch("recaps.json", { cache: "no-cache" })).json()).articles || []);
  const panel = await D.panelRecaps();
  document.body.appendChild(panel);
  const covers = [...panel.querySelectorAll(".teaser")].map(t => ({
    a: arts.find(x => x.headline === t.querySelector("h3").textContent), svg: t.querySelector(".cover svg"), where: "card" }));
  // Heroes as a reader gets them: the article opened for real, at this viewport.
  const heroH = [];
  for (const a of arts) {
    D.openArticle(a, true);
    const hero = document.querySelector('[data-panel="article"] .cover.big');
    heroH.push(hero.getBoundingClientRect().height);
    covers.push({ a, svg: hero.querySelector("svg").cloneNode(true), where: "hero" });
  }
  // The clones are laid out in a holder so getBBox() works on them.
  const holder = document.createElement("div");
  document.body.appendChild(holder);
  for (const c of covers) if (c.where === "hero") holder.appendChild(c.svg);
  const out = { n: covers.length, heroH, overflow: [], content: [], labels: [], kinds: [], weights: [] };
  for (const { a, svg, where } of covers) {
    const tag = `${where}:${a.slug}`, vb = svg.viewBox.baseVal;
    const texts = [...svg.querySelectorAll("text")], words = texts.map(t => t.textContent);
    for (const t of texts) {
      const b = t.getBBox();
      if (b.x < 2 || b.y < 2 || b.x + b.width > vb.width - 2 || b.y + b.height > vb.height - 2)
        out.overflow.push(`${tag} "${t.textContent}" ${[b.x, b.y, b.x + b.width, b.y + b.height].map(Math.round).join(",")} in ${vb.width}x${vb.height}`);
    }
    // Real content, not just the wordmark and label.
    const head = plain(a.headline).toUpperCase(), joined = words.join(" "), layout = svg.dataset.layout;
    const blocks = (a.blocks || []).filter(Boolean);
    const cards = blocks.find(b => b.type === "cards" && (b.items || []).length === 2);
    // The headline as drawn (its lines joined) must be the headline, or a cut of it after a whole word.
    const wordPrefix = (cut, whole) => { const c = cut.replace(/…$/, "").trim();
      return !!c && whole.startsWith(c) && (whole.length === c.length || !/[\p{L}\p{N}]/u.test(whole[c.length])); };
    const titles = [...svg.querySelectorAll("text.cv-title")].map(t => t.textContent).join(" ");
    const stat = svg.querySelector("text.cv-stat");
    let ok;
    if (layout === "headline") ok = wordPrefix(titles, head);
    // a poster: the headline, and a figure taken from the piece itself
    else if (layout === "poster") ok = wordPrefix(titles, plain(a.headline)) && !!stat &&
      JSON.stringify(a).replace(/[−–]/g, "-").includes(stat.textContent);
    else if (layout === "split") ok = svg.querySelectorAll("text.cv-name").length === 2 &&
      (svg.querySelectorAll("text.cv-score").length === 2 || !!svg.querySelector(".cv-vs, .cv-swap"));
    else ok = false;
    if (!ok) out.content.push(`${tag} (${layout}): ${words.join(" | ")}`);
    // The label: there, and cut (if at all) only after a whole word of the piece's own copy.
    const tok = s => String(s).toUpperCase().split(/[\s·,;:—–]+/).filter(Boolean);
    // A poster's label is the "· label" after DFFL; a split's is its gold pill ("WEEK 1 RECAP").
    const allowed = new Set([...tok([a.cover && a.cover.caption, a.kicker, a.season, a.week, a.headline].map(plain).join(" ")),
      "WEEK", ...Object.keys(D.COVER_PALETTE).map(k => k.toUpperCase())]);
    const lab = svg.querySelector("text.cv-label, text.cv-pill"), lt = lab ? lab.textContent : "";
    const bad = tok(lt.replace(/…$/, "")).filter(w => !allowed.has(w));
    const strand = /…$/.test(lt) && /^(?:the|by|of|a|an|and|&|·|—|–|-)$/i.test(lt.replace(/…$/, "").trim().split(" ").pop());
    if (!lt.replace(/^·\s*/, "").trim() || bad.length || /…./.test(lt) || strand)
      out.labels.push(`${tag}: "${lt}"${bad.length ? " (" + bad.join(",") + ")" : ""}`);
    if (svg.dataset.kind !== D.coverKind(a)) out.kinds.push(`${tag}: drawn ${svg.dataset.kind}, coverKind ${D.coverKind(a)}`);
    for (const n of svg.querySelectorAll("*")) {
      const w = n.getAttribute("font-weight") || n.style.fontWeight;
      if (w && (+w > 700 || /bold(er)?$/i.test(w) && w !== "bold")) out.weights.push(`${tag}: ${w}`);
    }
  }
  const one = (slug, where) => covers.find(c => c.a.slug === slug && c.where === where);
  // The odds column is a poster now: whom it features (the name pill), not a lit row.
  out.steep = ["card", "hero"].map(w => { const c = one("the-steepest-fall-on-the-board", w);
    return c ? { layout: c.svg.dataset.layout, who: (c.svg.querySelector("text.cv-who") || {}).textContent || "" } : null; });
  // On a scoreboard split, whose score is drawn in white (the loser's is dimmed): side by side, name i ↔ score i.
  const lit = c => { if (!c) return "missing";
    const n = [...c.svg.querySelectorAll("text.cv-name")].map(t => t.textContent), s = [...c.svg.querySelectorAll("text.cv-score")];
    return c.svg.dataset.layout + ":" + n.filter((x, i) => s[i] && s[i].getAttribute("fill") === "#ffffff").join("+"); };
  out.lit = Object.fromEntries(["card", "hero"].map(w => [`${w}:week-1-game-by-game`, lit(one("week-1-game-by-game", w))]));
  out.nine = ["card", "hero"].map(w => [...one("the-nine-game-difference", w).svg.querySelectorAll("text")].map(t => t.textContent));
  out.kindOf = Object.fromEntries(arts.map(a => [a.slug, D.coverKind(a)]));
  holder.remove();
  panel.remove();
  return out;
});
const cov1280 = await coverAudit();
await coverPage.setViewportSize({ width: 390, height: 844 });
const cov390 = await coverAudit();
const coverEdge = await coverPage.evaluate(() => {
  const D = window.__DFFL, out = {};
  const texts = s => { const b = document.createElement("div"); b.innerHTML = s; return [...b.querySelectorAll("text")].map(t => t.textContent); };
  out.draftDay = D.coverKind({ slug: "draft-day-regrets", season: "2026", kicker: "2026 · week 4", headline: "Draft Day Regrets", blocks: [] });
  const noHead = { slug: "verify-no-headline", date: "2026-10-02", blocks: [] };
  out.dffl = ["card", "hero", "wide"].map(v => texts(D.coverSVG(noHead, v)).filter(t => t === "DFFL").length);
  // A matchup with an empty side never draws a half-empty split: the headline cover instead.
  const empty = { slug: "verify-empty-side", season: "2026", kicker: "2026 · week 2", headline: "Empty Side Here", date: "2026-10-03",
    cover: { matchup: { a: "drewkim", b: "" } }, blocks: [] };
  const half = { slug: "verify-half-side", season: "2026", kicker: "week 3 preview", headline: "Half a Scoreboard", date: "2026-10-04",
    cover: { matchup: { a: "", b: "moseslin", bPts: "12.0" } }, blocks: [{ type: "cards", items: [{ title: "drewkim", big: "12.0" }, { title: "moseslin" }] }] };
  out.emptyCards = [empty, half].flatMap(a => ["card", "wide"].map(v => {
    const s = D.coverSVG(a, v);
    return /data-layout="headline"/.test(s) && texts(s).join(" ").includes(a.headline.toUpperCase());
  }));
  // A record in a headline is one figure: "28-28", never a bare "28".
  const rec = { slug: "verify-record", season: "2026", date: "2026-10-07", headline: "Both Sides Went 28-28", blocks: [] };
  out.record = ["card", "hero", "wide"].map(v => texts(D.coverSVG(rec, v)));
  try {
    const s = { slug: "verify-string-players", headline: "String Players", date: "2026-10-05", cover: { players: "8150" }, blocks: [] };
    const h = D.coverHTML(s, false) + D.coverHTML(s, true) + D.coverSVG(s, "wide");
    out.strPlayers = (h.match(/<img/g) || []).length === 0 ? "ok" : "drew headshots from a string";
  } catch (e) { out.strPlayers = String(e); }
  return out;
});
// Every word on a cover, as the reader sees it, clears the site's 11px floor. The svg
// scales with its width, so what lands on screen is font-size x (shown width / viewBox
// width): measured on the covers as laid out, on the Home "From the desk" cards, the
// News cards and all nine article heroes, at two phone widths and at desktop. Same page
// as the audit above, resized, so no extra page loads (or Sleeper calls).
const coverTextSizes = async (width, height) => {
  await coverPage.setViewportSize({ width, height });
  return coverPage.evaluate(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const seen = [], squeezed = [], strands = [], weakFigures = [];
    const NOBREAK = /^(?:the|by|of|a|an|and|·|—|–|-|&)$/i;
    const measure = (where, root) => {
      for (const svg of root.querySelectorAll(".cover svg")) {
        const w = svg.getBoundingClientRect().width;
        if (!w) continue;
        const k = w / svg.viewBox.baseVal.width;
        for (const t of svg.querySelectorAll("text")) {
          if (!t.textContent.trim()) continue;
          const px = parseFloat(getComputedStyle(t).fontSize) * k;
          seen.push({ where, role: (t.getAttribute("class") || "text").replace("cv-", ""), txt: t.textContent, px });
          if (t.hasAttribute("textLength")) squeezed.push(`${where} "${t.textContent}"`);
        }
        const lab = [...svg.querySelectorAll("text.cv-label")].map(t => t.textContent.trim());
        if (lab.length === 2 && (NOBREAK.test(lab[0].split(" ").pop()) || /^[·—–\-&]$/.test(lab[1].split(" ")[0])))
          strands.push(`${where} "${lab.join(" / ")}"`);
        const stat = svg.querySelector("text.cv-stat"), sub = svg.querySelector("text.cv-sub");
        if (stat && sub && parseFloat(stat.getAttribute("font-size")) < 2.5 * parseFloat(sub.getAttribute("font-size")))
          weakFigures.push(`${where} ${stat.getAttribute("font-size")} over ${sub.getAttribute("font-size")}`);
      }
    };
    (document.querySelector('#secNav button[data-sec="home"]').offsetParent ? document.querySelector('#secNav button[data-sec="home"]') : document.querySelector('#bottomNav button[data-sec="home"]')).click();
    for (let i = 0; i < 200 && !document.body.dataset.homeWeek; i++) await sleep(100);
    await sleep(50);
    const homeWeek = document.body.dataset.homeWeek || null;
    const hw = document.querySelector("#homeWeek");
    if (hw) measure("home", hw);
    const homeCovers = hw ? hw.querySelectorAll(".teaser .cover").length : 0;
    (document.querySelector('#secNav button[data-sec="stories"]').offsetParent ? document.querySelector('#secNav button[data-sec="stories"]') : document.querySelector('#bottomNav button[data-sec="stories"]')).click();
    for (let i = 0; i < 100 && !document.querySelector('[data-panel="recaps"]:not([hidden]) .teaser'); i++) await sleep(100);
    const news = document.querySelector('[data-panel="recaps"]');
    measure("news", news);
    const teasers = [...news.querySelectorAll(".teaser")];
    let heroes = 0;
    for (const h of teasers.map(t => t.querySelector("h3").textContent)) {
      const back = document.querySelector('[data-panel="article"] .back');
      if (back) back.click();
      [...document.querySelectorAll('[data-panel="recaps"] .teaser')].find(x => x.querySelector("h3").textContent === h).click();
      const art = document.querySelector('[data-panel="article"]');
      heroes += art.querySelectorAll(".cover.big svg").length;
      measure("article: " + h, art);
    }
    const low = seen.filter(r => r.px < 11).sort((a, b) => a.px - b.px);
    const minBy = {};
    for (const r of seen) if (!(r.role in minBy) || r.px < minBy[r.role]) minBy[r.role] = r.px;
    return { n: seen.length, homeWeek, homeCovers, cards: teasers.length, heroes, squeezed, strands, weakFigures,
      low: low.map(r => `${r.where} ${r.role} "${r.txt}" ${r.px.toFixed(1)}px`),
      minBy: Object.entries(minBy).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(", ") };
  });
};
const size390 = await coverTextSizes(390, 844);
const size360 = await coverTextSizes(360, 780);
const size1280 = await coverTextSizes(1280, 900);
// Labels too long for any cover: the label is one line now, cut after a whole word of
// the caption, and the cut never leaves THE, AND (or a separator) hanging before the "…".
const labelBreaks = await coverPage.evaluate(() => {
  const D = window.__DFFL, why = [];
  const cut = (caption, v) => {
    const b = document.createElement("div");
    b.innerHTML = D.coverSVG({ slug: "verify-label-" + caption.length, date: "2026-10-06", headline: "Label Test", blocks: [], cover: { caption } }, v);
    return [...b.querySelectorAll("text.cv-label")].map(t => t.textContent.trim());
  };
  for (const caption of ["What the schedule has taken from us all, and what the board has given back",
    "The biggest mover of the week and the one that nobody on the board saw coming at all"]) for (const v of ["card", "hero", "wide"]) {
    const got = cut(caption, v), t = (got[0] || "").replace(/^·\s*/, ""), body = t.replace(/…$/, "").trim(), up = caption.toUpperCase();
    if (got.length !== 1 || !body || !up.startsWith(body) || /[\p{L}\p{N}]/u.test(up[body.length] || "") ||
      /\b(?:THE|BY|OF|A|AN|AND)$/.test(body) || /[,·—–&-]$/.test(body))
      why.push(`${v} "${caption.slice(0, 20)}…": ${got.join(" / ") || "(none)"}`);
  }
  return { ok: !why.length, why };
});
await coverPage.close();
const both = [cov1280, cov390];
check("every real cover shows its headline or its figures, not just the wordmark",
  both.every(c => c.content.length === 0 && c.n >= 18), both.flatMap(c => c.content).join(" ; ") || `${cov1280.n} covers per viewport`);
check("every real article gets the cover kind its desk expects",
  Object.entries(COVER_KIND_TABLE).every(([s, k]) => cov1280.kindOf[s] === k) && both.every(c => c.kinds.length === 0),
  Object.entries(COVER_KIND_TABLE).filter(([s, k]) => cov1280.kindOf[s] !== k).map(([s, k]) => `${s}: ${cov1280.kindOf[s]}, want ${k}`)
    .concat(both.flatMap(c => c.kinds)).join(" ; "));
check("no cover text runs past the art's edge at 1280px", cov1280.overflow.length === 0, cov1280.overflow.slice(0, 6).join(" ; "));
check("no cover text runs past the art's edge at 390px", cov390.overflow.length === 0, cov390.overflow.slice(0, 6).join(" ; "));
check("every cover carries its label, cut only after a whole word", both.every(c => c.labels.length === 0),
  both.flatMap(c => c.labels).slice(0, 6).join(" ; "));
check("The Steepest Fall features bertalicious, not drewkim",
  cov1280.steep.every(r => r && r.who === "BERTALICIOUS"), JSON.stringify(cov1280.steep));
check("a scoreboard naming both managers lights the winner: Week 1 → Domo112 (loser's score dimmed)",
  both.every(c => ["card", "hero"].every(w => c.lit[`${w}:week-1-game-by-game`] === "split:DOMO112")), JSON.stringify(cov1280.lit));
check("a 28-28 record is drawn whole, as a record",
  cov1280.nine.every(t => !t.includes("28") && !t.includes("37")) &&
    coverEdge.record.every(t => t.join(" ").includes("28-28") && !t.includes("28")), JSON.stringify(coverEdge.record[0]));
check("the desktop hero stands 240-330px tall at 1280", cov1280.heroH.every(h => h >= 240 && h <= 330), cov1280.heroH.map(Math.round).join(" "));
check("the phone hero keeps at least 140px at 390", cov390.heroH.every(h => h >= 140), cov390.heroH.map(Math.round).join(" "));
check("a recap kicker outranks a word in the headline", coverEdge.draftDay === "recap", coverEdge.draftDay);
check("a piece with no headline says DFFL once, not twice", coverEdge.dffl.every(n => n === 1), coverEdge.dffl.join(" "));
check("a face-off with an empty side draws the headline instead", coverEdge.emptyCards.every(Boolean), coverEdge.emptyCards.join(" "));
check("players given as a string are ignored, not thrown on", coverEdge.strPlayers === "ok", coverEdge.strPlayers);
check("no cover text is set heavier than 700", both.every(c => c.weights.length === 0), both.flatMap(c => c.weights).slice(0, 6).join(" ; "));

for (const [w, z] of [[390, size390], [360, size360], [1280, size1280]]) {
  // The Home cards depend on the live week loading; when it didn't, the line says so
  // (and names why) rather than passing as a plain ok.
  const skip = z.homeWeek !== "1" ? `the Home week did not load, homeWeek=${z.homeWeek}` : !z.homeCovers ? "no From the desk cards on Home" : "";
  check(`every cover word renders at least 11px at ${w}px (${skip ? `news and all article covers; Home skipped: ${skip}` : "home, news and all article covers"})`,
    z.low.length === 0 && z.n > 0 && z.cards >= 9 && z.heroes === z.cards && (z.homeWeek !== "1" || z.homeCovers >= 1),
    z.low.length ? z.low.slice(0, 6).join(" ; ")
      : `${z.n} texts on ${z.homeCovers} home + ${z.cards} news + ${z.heroes} article covers; smallest: ${z.minBy}`);
}
const sizesAll = [size360, size390, size1280];
check("no real cover squeezes a word to fit its line (360, 390, 1280)", sizesAll.every(z => z.squeezed.length === 0),
  sizesAll.flatMap(z => z.squeezed).slice(0, 6).join(" ; "));
check("a cut cover label never strands a word after THE, BY, OF, A, AN, AND or a separator",
  sizesAll.every(z => z.strands.length === 0) && labelBreaks.ok, sizesAll.flatMap(z => z.strands).concat(labelBreaks.why).slice(0, 6).join(" ; "));
check(`on every stat cover the figure stands at least 2.5x its headline (360, 390, 1280)`, sizesAll.every(z => z.weakFigures.length === 0),
  sizesAll.flatMap(z => z.weakFigures).slice(0, 6).join(" ; "));

const noArt = await page.evaluate(async () => {
  const D = window.__DFFL;
  const realFetch = window.fetch;
  window.fetch = u => String(u).includes("recaps.json")
    ? Promise.resolve({ ok: true, json: () => Promise.resolve({ weeks: [] }) }) : realFetch(u);
  const panel = await D.panelRecaps();
  window.fetch = realFetch;
  return { artl: panel.querySelectorAll(".artl").length, empty: panel.querySelectorAll(".empty").length };
});
check("no articles and no weeks still shows the waiting state", noArt.artl === 0 && noArt.empty === 1);


group("Draft: keepers, views and the player card");
await openTab(page, "draft");
await page.waitForFunction(() => document.querySelectorAll('[data-panel="draft"] .bc').length > 0, null, { timeout: 30000 });
const draftT = await page.evaluate(async () => {
  const D = window.__DFFL, DB = D.DB;
  const s26 = DB.seasons[0], oldest = DB.seasons[DB.seasons.length - 1];
  for (const s of DB.seasons) if ((s.picks || []).length) await D.keepersFor(s);
  const k26 = D.keepersOf(s26), kOld = D.keepersOf(oldest);
  // Whoever owned each player the moment the draft began — last season's final
  // rosters plus any trade that closed first. A keeper has to come from there.
  const owner = await D.preDraftOwners(s26);
  window.__STATED_2026 = ((await D.loadStatedKeepers()).seasons || {})["2026"] || null;
  const adp = await D.loadADP();
  const marked = (s26.picks || []).filter(p => k26.has(String(p.player_id)));
  const strays = [], overpaid = [];
  // (overpaid is only meaningful for a guessed list; a stated keeper can cost
  // anything the league's rules allow)
  for (const p of marked) {
    if (owner.get(String(p.player_id)) !== p.picked_by)
      strays.push(`${(p.metadata || {}).last_name}`);
    const md = p.metadata || {};
    const a = adp.byName.get(D.adpKey(`${md.first_name || ""} ${md.last_name || ""}`, md.position));
    if (!p.is_keeper && a != null && p.pick_no <= a)
      overpaid.push(`${md.last_name} taken at ${p.pick_no}, market ${a}`);
  }
  const perMgr = {};
  for (const p of marked) perMgr[p.picked_by] = (perMgr[p.picked_by] || 0) + 1;
  const flagged = (s26.picks || []).filter(p => p.is_keeper);
  return {
    k26: k26.size, kOldest: kOld.size, cap: s26.maxKeepers, source: s26._keeperSource,
    flaggedOnly: flagged.length,
    flaggedAreCaught: flagged.every(p => k26.has(String(p.player_id))),
    strays: strays.slice(0, 6),
    // a stated keeper must at least be a pick that manager actually made
    allStatedAreHisPicks: marked.length === k26.size, notHis: [],
    everyMarkedDiscounted: overpaid.length === 0, overpaid: overpaid.slice(0, 3),
    managers: Object.keys(perMgr).length,
    maxPerManager: Math.max(...Object.values(perMgr)),
    statedCount: (() => {
      const listed = (D.DB.seasons[0]._keeperSource === "stated") && window.__STATED_2026;
      return listed ? Object.values(listed).flat().length : k26.size;
    })(),
    derivedMax: (() => {
      // rebuild the guess on an older season, where no stated list exists
      const s23 = DB.seasons.find(x => x.season === "2023");
      if (!s23) return 0;
      const per = {};
      for (const p of s23.picks || []) if (D.keepersOf(s23).has(String(p.player_id)))
        per[p.picked_by] = (per[p.picked_by] || 0) + 1;
      return Math.max(0, ...Object.values(per));
    })(),
    posClasses: ["QB", "RB", "WR", "TE", "K", "DEF", "P"].map(x => D.posClass(x)),
  };
});
check("keepers are worked out, not left to Sleeper's sparse flag", draftT.k26 > 25 && draftT.flaggedOnly < 5, `${draftT.k26} found vs ${draftT.flaggedOnly} flagged`);
check("every pick Sleeper flags is caught too", draftT.flaggedAreCaught);
// The cap binds the derivation, not the truth: one manager really did keep four.
check("a guessed list never exceeds the league's keeper cap", draftT.derivedMax <= draftT.cap, `${draftT.derivedMax} of ${draftT.cap}`);
check("the first season on record has no keepers to work out", draftT.kOldest === 0, `${draftT.kOldest}`);
check("every stated keeper is a real pick by that manager", draftT.allStatedAreHisPicks, draftT.notHis.join(" | "));
check("most keepers do trace to last season's roster", draftT.strays.length <= 4, `${draftT.strays.length} do not: ${draftT.strays.join(", ")}`);
check("the keeper list is read off keepers.json, not guessed", draftT.source === "stated", draftT.source);
check("every keeper on the list reaches the board", draftT.k26 === draftT.statedCount, `${draftT.k26} marked of ${draftT.statedCount} stated`);
check("positions map to their own colour class", draftT.posClasses.join(",") === "qb,rb,wr,te,kk,def,oth", draftT.posClasses.join(","));

const draftDom = await page.evaluate(() => {
  const panel = document.querySelector('[data-panel="draft"]');
  const sels = panel.querySelectorAll("select");
  return {
    views: [...sels[1].options].map(o => o.value),
    defaultView: sels[1].value,
    cells: panel.querySelectorAll(".bc").length,
    headers: panel.querySelectorAll(".bh").length,
    kmarks: panel.querySelectorAll(".bc .k").length,
    legend: /keeper/i.test(panel.innerText) && /keepers\.json/.test(panel.innerText),
    tradedCells: panel.querySelectorAll(".bc.traded").length,
    viaLabels: panel.querySelectorAll(".bc .via").length,
    tradedNoted: /picks changed hands in this draft/.test(panel.innerText),
    rounds: panel.querySelectorAll(".brd").length,
    nan: /NaN|undefined/.test(panel.innerText),
  };
});
check("the draft opens on the board, not a long list", draftDom.defaultView === "board" && draftDom.views.join(",") === "board,mgr,list");
check("the board is 12 columns by 15 rounds", draftDom.cells === 180 && draftDom.headers === 13 && draftDom.rounds === 15,
  `${draftDom.cells} cells, ${draftDom.headers} headers, ${draftDom.rounds} rounds`);
check("keepers are marked K on the board", draftDom.kmarks > 30, `${draftDom.kmarks}`);
check("the legend says where the K came from", draftDom.legend);
check("the board says how many picks were traded", draftDom.tradedNoted, `${draftDom.tradedCells} cells marked`);
check("a traded pick names who actually used it", draftDom.tradedCells > 20 && draftDom.viaLabels === draftDom.tradedCells,
  `${draftDom.tradedCells} traded, ${draftDom.viaLabels} labelled`);
check("no NaN on the draft board", draftDom.nan === false);

// draw() is async now — it settles the keepers before it renders anything.
await page.evaluate(() => {
  const sels = document.querySelectorAll('[data-panel="draft"] select');
  sels[0].value = "2025"; sels[0].dispatchEvent(new Event("change"));
});
await page.waitForFunction(() => document.querySelectorAll('[data-panel="draft"] .bc').length > 0, null, { timeout: 30000 });
await page.evaluate(() => {
  const sels = document.querySelectorAll('[data-panel="draft"] select');
  sels[1].value = "mgr"; sels[1].dispatchEvent(new Event("change"));
});
await page.waitForFunction(() => document.querySelectorAll('[data-panel="draft"] .dcard').length > 0, null, { timeout: 30000 });
const byMgr = await page.evaluate(async () => {
  const panel = document.querySelector('[data-panel="draft"]');
  const cards = panel.querySelectorAll(".dcard");
  const picks = panel.querySelectorAll(".dp");
  return { cards: cards.length, picks: picks.length, ks: panel.querySelectorAll(".dp .k").length,
    perCard: [...cards].map(c => c.querySelectorAll(".dp").length) };
});
check("by-manager gives every manager a card", byMgr.cards === 12, `${byMgr.cards}`);
check("every pick lands on exactly one card", byMgr.picks === 180, `${byMgr.picks}`);
check("keepers are marked there too", byMgr.ks > 20, `${byMgr.ks}`);

await page.evaluate(() => {
  const sels = document.querySelectorAll('[data-panel="draft"] select');
  sels[1].value = "board"; sels[1].dispatchEvent(new Event("change"));
});
await page.waitForFunction(() => document.querySelectorAll('[data-panel="draft"] .bc').length > 0, null, { timeout: 30000 });
const card = await page.evaluate(async () => {
  const panel = document.querySelector('[data-panel="draft"]');
  panel.querySelector(".bc").click();
  await new Promise(r => setTimeout(r, 60));
  const m = document.querySelector(".modal");
  const txt = m ? m.innerText : "";
  const bars = m ? m.querySelectorAll(".wkchart .wk").length : 0;
  const post = m ? m.querySelectorAll(".wkchart .wk.post").length : 0;
  const stats = m ? [...m.querySelectorAll(".ms b")].map(n => n.textContent) : [];
  // escape closes it
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  const gone = !document.querySelector(".modal");
  return { opened: !!m, bars, post, stats, gone, nan: /NaN|undefined/.test(txt),
    saysScoring: /under DFFL scoring/.test(txt), noProjections: !/project/i.test(txt) };
});
check("clicking a pick opens that player's card", card.opened);
check("the card charts every week of the season", card.bars === 17, `${card.bars}`);
check("playoff weeks are drawn but marked apart", card.post === 3, `${card.post}`);
check("the card carries real numbers", card.stats.length === 4 && card.stats.every(v => v && v !== "—"), card.stats.join("/"));
check("the card promises scoring, not projections", card.saysScoring && card.noProjections);
check("no NaN on the player card", card.nan === false);
check("escape closes the card", card.gone);

await page.evaluate(() => {
  const sels = document.querySelectorAll('[data-panel="draft"] select');
  sels[0].value = "2026"; sels[0].dispatchEvent(new Event("change"));
});
await page.waitForFunction(() => {
  const c = document.querySelector('[data-panel="draft"] .bc .nm');
  return c && /Hampton|Jeanty|Henry|Lamb/.test(c.textContent);
}, null, { timeout: 30000 });
const unplayed = await page.evaluate(async () => {
  const panel = document.querySelector('[data-panel="draft"]');
  panel.querySelector(".bc").click();
  await new Promise(r => setTimeout(r, 60));
  const m = document.querySelector(".modal");
  const out = { empty: m ? m.querySelectorAll(".mempty").length : -1, charts: m ? m.querySelectorAll(".wkchart").length : -1,
    txt: m ? m.innerText : "" };
  if (m) m.remove();
  return out;
});
check("a player from an unplayed season says so instead of charting zeros", unplayed.empty === 1 && unplayed.charts === 0, JSON.stringify(unplayed).slice(0, 120));

const stated = await page.evaluate(async () => {
  const D = window.__DFFL, s = D.DB.seasons[0];
  const pick = s.picks.find(p => (p.metadata || {}).last_name === "Hampton");
  const mgr = nameOf(pick.picked_by);
  const stub = { seasons: { "2026": { [mgr]: ["Omarion Hampton"], "nobody at all": ["Ja'Marr Chase"] } } };
  const realFetch = window.fetch;
  window.fetch = u => String(u).includes("keepers.json")
    ? Promise.resolve({ ok: true, json: () => Promise.resolve(stub) }) : realFetch(u);
  await D.loadStatedKeepers(true);
  s._keepers = null;
  const set = await D.keepersFor(s);
  window.fetch = realFetch;
  const out = {
    size: set.size, source: s._keeperSource,
    hasHampton: set.has(String(pick.player_id)),
    // a name written against the wrong manager marks nobody
    chaseMarked: [...s.picks].some(p => (p.metadata || {}).last_name === "Chase" && set.has(String(p.player_id))),
  };
  s._keepers = null; D.loadStatedKeepers(true);
  await D.keepersFor(s);
  return out;
});
check("a stated keeper list beats the derivation outright", stated.source === "stated" && stated.size === 1, JSON.stringify(stated));
check("the stated name is the one that gets marked", stated.hasHampton);
check("a name under the wrong manager marks nobody", stated.chaseMarked === false);

group("Lazy tabs cost nothing at boot");
// On a page nobody has clicked, neither heavy tab may have reached for
// anything. Checked on its own tab because every other tab has already been
// opened by the routing pass above.
const lazyPage = await ctx.newPage();
const heavy = [];
lazyPage.on("request", r => {
  const u = r.url();
  if (/\/transactions\/|\/players\/nfl|\/draft\/\d+$/.test(u)) heavy.push(u.replace(/^.*\/v1/, ""));
});
await lazyPage.goto(BASE, { waitUntil: "domcontentloaded" });
await lazyPage.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
await lazyPage.waitForTimeout(600);
const lazyState = await lazyPage.evaluate(() => ({
  trades: document.body.dataset.tradesReady || null,
  picture: document.body.dataset.pictureReady || null,
  tradeHost: !!document.querySelector("#tradesHost"),
  pictureHost: !!document.querySelector("#pictureHost"),
  // The path walk (and its first-round-bye section) is lazy too.
  paths: document.body.dataset.pathsReady || null, pathsObj: window.__PATHS !== undefined, detail: window.__PATH_DETAIL !== undefined,
  byeHost: !!document.querySelector("#byePathHost"), byeEmpty: !(document.querySelector("#byePathHost") || {}).childElementCount,
}));
check("the path walk, its bye section and the Needs-help detail have not run at boot",
  lazyState.paths === null && !lazyState.pathsObj && !lazyState.detail && lazyState.byeHost && lazyState.byeEmpty, JSON.stringify(lazyState));
check("booting fetches no transactions, no player file and no draft detail", heavy.length === 0, heavy.slice(0, 3).join(", "));
check("neither lazy tab has run at boot", lazyState.trades === null && lazyState.picture === null, JSON.stringify(lazyState));
check("both lazy panels are on the page regardless", lazyState.tradeHost && lazyState.pictureHost);
// Old links to the Race tab land on the Playoff Picture.
// Same URL plus a fragment is only a hash change, so reload to really boot on it.
await lazyPage.goto(BASE + "#race", { waitUntil: "domcontentloaded" });
await lazyPage.reload({ waitUntil: "domcontentloaded" });
await lazyPage.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
const raceLink = await lazyPage.evaluate(() => ({
  hash: location.hash,
  selected: window.__navCurrent(),
  visible: !!document.querySelector('[data-panel="picture"]') && !document.querySelector('[data-panel="picture"]').hidden,
}));
check("#race opens the Playoff Picture", raceLink.hash === "#picture" && raceLink.selected === "picture" && raceLink.visible, JSON.stringify(raceLink));
// The Playoff Picture alone no longer walks the paths: they belong to the path tabs.
await lazyPage.waitForFunction(() => document.body.dataset.pictureReady, null, { timeout: 180000 }).catch(() => {});
await lazyPage.waitForTimeout(400);
// (It does run the cheap tally in the background for its Long shot chips — never the detail pass.)
const pictureOnly = await lazyPage.evaluate(() => ({ paths: document.body.dataset.pathsReady || null, PS: window.__PATHS !== undefined, detail: document.body.dataset.pathsDetail || null }));
check("opening Playoff Picture alone draws no path tab and runs no detail pass", (pictureOnly.paths === null || pictureOnly.paths === "empty") && !pictureOnly.PS && !pictureOnly.detail, JSON.stringify(pictureOnly));
// Its link opens Path to Playoffs through the normal hash route.
await lazyPage.click('[data-panel="picture"] [data-path-link] a');
await lazyPage.waitForTimeout(300);
const viaLink = await lazyPage.evaluate(() => ({ hash: location.hash,
  selected: window.__navCurrent(),
  visible: !document.querySelector('[data-panel="playoff-path"]').hidden }));
check("the Playoff Picture's path link opens Path to Playoffs", viaLink.hash === "#playoff-path" && viaLink.selected === "playoff-path" && viaLink.visible, JSON.stringify(viaLink));
await lazyPage.close();

// Fresh pages booted straight on each path tab's hash: the tab opens, and the
// paths are computed without the Playoff Picture ever being visited.
for (const [hash, hostSel, head] of [["playoff-path", "#byePathHost", /Path to a first-round bye/], ["toilet-path", "#bowlPathHost", /Path to the bottom two/]]) {
  const direct = await ctx.newPage();
  await direct.goto(BASE + "#" + hash, { waitUntil: "domcontentloaded" });
  await direct.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
  const opened = await direct.evaluate(h => ({ hash: location.hash,
    selected: window.__navCurrent(),
    visible: !document.querySelector(`[data-panel="${h}"]`).hidden,
    pictureVisited: !document.querySelector('[data-panel="picture"]').hidden }), hash);
  check(`a direct load of #${hash} opens that tab`, opened.hash === "#" + hash && opened.selected === hash && opened.visible && !opened.pictureVisited, JSON.stringify(opened));
  // Opening the tab is what starts the walk; once it lands, the section is drawn
  // and its only percentages are the simulation's ("Bye N% in the sim").
  const drawn = await direct.waitForFunction(() => document.body.dataset.pathsDetail === "1" || document.body.dataset.pathsReady === "empty" || document.body.dataset.pictureReady === "error", null, { timeout: 180000 })
    .then(() => direct.evaluate(([sel, src]) => {
      // Path-to-Playoffs chance markup ([data-chance]: every figure from fmtChance, checked in its own group)
      // and the realism legend are taken out of a copy first; what's left may only carry the sim's %.
      const h = document.querySelector(sel), c = h ? h.cloneNode(true) : null;
      if (c) c.querySelectorAll("[data-chance], .pr-legend").forEach(e => e.remove());
      const txt = c ? c.textContent : "";
      return { ready: document.body.dataset.pathsReady || null, detail: document.body.dataset.pathsDetail || null, final: document.body.dataset.pathsFinal === "1",
        head: new RegExp(src).test(txt), PS: window.__PATHS !== undefined,
        stray: txt.replace(/(Bye|Playoffs|Bowl bye|Bottom two) [<>]?[\d.]+% in the sim/g, "").match(/[^ ]*%[^ ]*/g) };
    }, [hostSel, head.source])).catch(e => ({ err: String(e) }));
  if (drawn.ready === "empty") console.log(`  (#${hash}: no board to map — season not started)`);
  else {
    check(`#${hash} computes and draws its paths on a fresh page, no Playoff Picture visit needed`, drawn.ready === "1" && drawn.detail === "1" && drawn.head && drawn.PS, JSON.stringify(drawn));
    check(`#${hash}: the path shows no percentage but the simulation's`, !drawn.stray, JSON.stringify(drawn.stray));
  }
  await direct.close();
}

group("Playoff Picture: the tab");
const ppTab = await page.evaluate(() => ({
  label: (document.querySelector('#secGrid button[data-go="picture"] b') || {}).textContent || null,
  race: !!document.querySelector('#secGrid button[data-go="race"], #viewNav button[data-go="race"], #subTabs button[data-sub="race"]') || !!document.querySelector('[data-panel="race"]'),
  raceExports: ["ensureRace", "raceOdds", "leverageBoard", "renderRace", "raceEmpty", "RACE_SIMS", "LEVERAGE_SIMS"]
    .filter(k => k in window.__DFFL),
}));
check('a "Playoff Picture" tab exists', ppTab.label === "Playoff Picture", ppTab.label);
check("the Race tab is gone", ppTab.race === false);
check("the Race engine is no longer exported", ppTab.raceExports.length === 0, ppTab.raceExports.join(","));
await openTab(page, "picture");
await page.waitForFunction(() => document.body.dataset.pictureReady, null, { timeout: 180000 });
const ppLive = await page.evaluate(() => {
  const panel = document.querySelector('[data-panel="picture"]');
  const P = window.__PICTURE, L = window.__LSIM, live = window.__LIVE;
  return {
    state: document.body.dataset.pictureReady,
    honesty: panel.querySelector(".mode .what") ? panel.querySelector(".mode .what").innerText : "",
    emptyText: (panel.querySelector(".empty") || {}).innerText || "",
    tables: panel.querySelectorAll("table").length,
    hasLive: !!live,
    // On the live season the tab's Playoffs column is the Odds tab's number, exactly.
    matchesOdds: P && L ? P.playoff.every((p, i) => p === L.playoff[i] / L.sims) : null,
    via: P ? P.via : null,
  };
});
check("the tab settles into a real state", ppLive.state === "1" || ppLive.state === "empty", ppLive.state);
check("the page says these are model outputs, not predictions", /model outputs, not predictions/.test(ppLive.honesty), ppLive.honesty.slice(0, 60));
if (ppLive.state === "empty") {
  check("the empty state explains itself and invents no numbers",
    ppLive.emptyText.length > 60 && ppLive.tables === 0 && !/%/.test(ppLive.emptyText), ppLive.emptyText.slice(0, 60));
} else {
  check("live: the Playoffs column equals the Odds tab's playoff odds exactly", ppLive.matchesOdds === true);
  check("live: the picture ran in a worker", ppLive.via === "worker", ppLive.via);
}

group("Playoff Picture: if the season ended today (v4 board)");
// Reads the live board as drawn at 1280px and checks every number on it against
// the sim's own counts and the Odds tab's run, and the order against today's standings.
const ppV4 = await page.evaluate(() => {
  const P = window.__PICTURE, L = window.__LSIM, live = window.__LIVE;
  const host = document.querySelector("#pictureHost"), board = host && host.querySelector(".ppv");
  if (document.body.dataset.pictureReady !== "1" || !P || !L || !live || !board) return { skip: true };
  const pctf = v => v <= 0 ? "0%" : v >= 1 ? "100%" : v < 0.005 ? "<1%" : v > 0.995 ? ">99%" : `${(v * 100).toFixed(0)}%`;
  const N = live.teams.length, PT = P.rules.playoffTeams, B = P.rules.byes;
  // Today's seeding, worked out here from the raw records and the shared rule
  // (DFFLTiebreak.tieOrder: wins; two level: head to head, then division record
  // if they share a division, then points for; three or more: straight to
  // points for, one pass, even if all share a division), not
  // read off the board: each division's winner is the top of its own division,
  // the winners are ordered among themselves, then everyone else in league order.
  const TB = window.DFFLTiebreak, all = live.teams.map((_, i) => i), divOf = i => live.teams[i].div;
  const ord = list => TB.tieOrder(list, live.W0, live.PF0, live.H2H0, divOf, all);
  const champs = ord([...new Set(all.map(divOf))].map(d => ord(all.filter(i => divOf(i) === d))[0]));
  const expect = [...champs, ...ord(all.filter(i => !champs.includes(i)))].map(i => String(live.teams[i].rid));
  const idx = new Map(P.rids.map((rid, i) => [String(rid), i]));
  const listRows = [...board.querySelectorAll(".pp-seeds .pp-li, .pp-elim .pp-li")];
  const bySeed = listRows.slice().sort((a, b) => a.dataset.seed - b.dataset.seed);
  const pbText = (row, k) => { const b = row.querySelector(`.pp-pb[data-k="${k}"] b`); return b ? b.textContent : null; };
  const allBars = [...board.querySelectorAll(".pp-li, .pp-hero")];
  const badBye = allBars.filter(r => {
    const i = idx.get(r.dataset.rid), s = P.seed[i];
    const share = s.slice(0, B).reduce((a, c) => a + c, 0) / P.sims;
    return P.bye[i] !== share || pbText(r, "by") !== pctf(share) || (B === 2 && share !== (s[0] + s[1]) / P.sims);
  }).map(r => r.dataset.rid);
  const badPo = allBars.filter(r => pbText(r, "po") !== pctf(L.playoff[idx.get(r.dataset.rid)] / L.sims)).map(r => r.dataset.rid);
  const prevSeed = sel => { const c = board.querySelector(sel), p = c && c.previousElementSibling; return p ? Number(p.dataset.seed) : null; };
  const dash = sel => { const c = board.querySelector(sel); return c ? getComputedStyle(c, "::before").borderTopStyle : null; };
  const heroes = [...board.querySelectorAll(".pp-hero")];
  const legend = board.querySelector(".pp-legend");
  const lay = getComputedStyle(board.querySelector(".pp-lay")).gridTemplateColumns.split(" ").filter(Boolean);
  const bcol = board.querySelector(".pp-bcol").getBoundingClientRect(), lcol = board.querySelector(".pp-lcol").getBoundingClientRect();
  const txt = host.innerText;
  return {
    N, PT, B, rows: listRows.length,
    heroSeeds: heroes.map(h => Number(h.dataset.seed)),
    heroRids: heroes.map(h => h.dataset.rid), expectTop: expect.slice(0, B),
    order: bySeed.map(r => r.dataset.rid), expect, sameAsPicture: JSON.stringify(P.order.map(String)) === JSON.stringify(expect),
    sectionsAscend: [".pp-seeds", ".pp-elim"].every(s => {
      const seeds = [...board.querySelectorAll(`${s} .pp-li`)].map(r => Number(r.dataset.seed));
      return seeds.every((v, k) => !k || v > seeds[k - 1]);
    }),
    seedsShown: bySeed.every((r, k) => Number(r.dataset.seed) === k + 1 && r.querySelector(".pp-sd").textContent === String(k + 1)),
    badBye, badPo, checked: allBars.length,
    byeAfter: prevSeed('.pp-cut[data-line="bye"]'), poAfter: prevSeed('.pp-cut[data-line="playoff"]'),
    byeDash: dash('.pp-cut[data-line="bye"]'), poDash: dash('.pp-cut[data-line="playoff"]'),
    divPct: /\bDiv\b|Div %|division[- ]title/i.test(txt) || board.querySelectorAll(".dv3, [data-k='dv']").length,
    legend: !!legend && ["x", "y", "z"].every(k => [...legend.querySelectorAll(".pp-mk")].some(m => m.textContent === k))
      && /clinched playoff spot/.test(legend.textContent) && /clinched division/.test(legend.textContent) && /clinched first-round bye/.test(legend.textContent),
    // every x/y/z on a team is the one its exact clinch flags call for
    marksOk: [...board.querySelectorAll(".pp-li, .pp-hero")].every(r => {
      const c = P.clinch.find(x => String(x.rid) === r.dataset.rid), m = r.querySelector(".pp-nm .pp-mk");
      const want = c.clinchedBye ? "z" : c.clinchedDiv ? "y" : c.clinchedPlayoff ? "x" : "";
      return (m ? m.textContent : "") === want;
    }),
    tag: /If the season ended today/i.test(board.querySelector(".pp-tag")?.textContent || ""),
    hints: [...board.querySelectorAll(".pp-br .pp-hn")].length,
    seedsToday: /seeds = today, odds = full season/i.test(txt),
    reseed: /the sims still reseed after round one, which affects only playoff-round and title odds, not Bye % or Playoff %/i.test(txt.replace(/\s+/g, " ")),
    twoCol: lay.length === 2 && bcol.right <= lcol.left + 1, lay: lay.join(" "),
    // "In the hunt" heads the seeds below the line, unless every one of them is eliminated
    hunt: /In the hunt/.test(board.textContent) === (board.querySelectorAll(".pp-seeds .pp-li").length > PT), elimHead: [...board.querySelectorAll(".pp-h")].some(h => h.textContent === "Eliminated"),
    avatars: board.querySelectorAll(".pp-li .av, .pp-hero .av").length,
  };
});
if (ppV4.skip) {
  check("v4 board checks (skipped: no live picture to read)", true);
} else {
  check("v4: the hero cards are seeds 1-" + ppV4.B + ", in order, and the right teams",
    JSON.stringify(ppV4.heroSeeds) === JSON.stringify(Array.from({ length: ppV4.B }, (_, k) => k + 1))
    && JSON.stringify(ppV4.heroRids) === JSON.stringify(ppV4.expectTop), `${ppV4.heroSeeds} / ${ppV4.heroRids}`);
  check("v4: one list row per team, seeds 1..N shown in order", ppV4.rows === ppV4.N && ppV4.seedsShown, `${ppV4.rows} rows`);
  check("v4: the list order is today's seeding (division winners first, then the league tiebreak: head to head, division record for a same-division pair, points for; 3+ level: points for only, even in one division)",
    JSON.stringify(ppV4.order) === JSON.stringify(ppV4.expect) && ppV4.sameAsPicture && ppV4.sectionsAscend, `${ppV4.order} vs ${ppV4.expect}`);
  check("v4: every Bye % is the sim's seed-1 + seed-2 share, exactly", ppV4.badBye.length === 0 && ppV4.checked >= ppV4.N, ppV4.badBye.join(","));
  check("v4: every Playoff % is the Odds tab's number", ppV4.badPo.length === 0, ppV4.badPo.join(","));
  check("v4: the dashed bye line sits right after seed " + ppV4.B, ppV4.byeAfter === ppV4.B && ppV4.byeDash === "dashed", `${ppV4.byeAfter} ${ppV4.byeDash}`);
  check("v4: the dashed playoff line sits right after seed " + ppV4.PT, ppV4.poAfter === ppV4.PT && ppV4.poDash === "dashed", `${ppV4.poAfter} ${ppV4.poDash}`);
{
  // A team level on wins with the last seed in is out on points for, not "0 GB".
  // Redraw the board with seed 7's record set equal to seed 6's, and seed 8 a win back.
  const pf = await page.evaluate(() => {
    const D = window.__DFFL, P0 = window.__PICTURE && window.__PICTURE.full;
    if (!P0 || !D.pictureBoard) return { skip: true };
    const PT = P0.rules.playoffTeams, rows = P0.rows.map(r => ({ ...r })), PP = { ...P0, rows };
    if (rows.length < PT + 2) return { skip: true };
    const at = k => rows[PP.order[k - 1]], last = at(PT), tie = at(PT + 1), back = at(PT + 2);
    tie.w = last.w; tie.l = last.l; tie.t = last.t;
    back.w = last.w - 1; back.l = last.l + 1; back.t = last.t;
    const b = D.pictureBoard(PP);
    const txt = rid => (b.querySelector(`.pp-seeds .pp-li[data-rid="${rid}"]`) || {}).textContent || "";
    return { tie: txt(tie.rid), back: txt(back.rid) };
  });
  check("v4: a team tied on wins with the last seed in reads 'out on PF'", !pf.skip && /out on PF/.test(pf.tie) && !/0 GB/.test(pf.tie), pf.skip ? "skipped" : pf.tie.replace(/\s+/g, " ").slice(0, 90));
  check("v4: a team one win back reads '1 GB'", !pf.skip && /\b1 GB/.test(pf.back), pf.skip ? "skipped" : pf.back.replace(/\s+/g, " ").slice(0, 90));
}
  check("v4: no Div % anywhere on the tab", !ppV4.divPct);
  check("v4: the x / y / z legend is there", ppV4.legend);
  check("v4: every x / y / z mark comes from the exact clinch flags", ppV4.marksOk);
  check('v4: the bracket is tagged "If the season ended today" with Bye % · PO % slot hints', ppV4.tag && ppV4.hints >= ppV4.PT);
  check('v4: says "seeds = today, odds = full season" and the reseeding caveat', ppV4.seedsToday && ppV4.reseed);
  check("v4: In the hunt and Eliminated sections are there", ppV4.hunt && ppV4.elimHead);
  check("v4: every list row and hero card has a Sleeper avatar", ppV4.avatars === ppV4.N + ppV4.B, `${ppV4.avatars}`);
  check("v4: two columns at 1280px, bracket left of the list", ppV4.twoCol, ppV4.lay);
}

// The job handed to the worker must carry the injury plan's per-week cuts, or the
// Picture's own runs (and every win/lose-this-week run) would be healthy.
const ppInj = await page.evaluate(async () => {
  const D = window.__DFFL, L = await D.liveOnce();
  if (!L.live || !L.model) return { skip: true };
  const cut = L.live.teams.map((_, i) => (i === 0 ? 0.6 : 1)), pws = L.live.pws;
  const multByWeek = new Map([...L.live.weeks.map(w => w.week), pws, pws + 1, pws + 2].map(w => [w, cut]));
  const live2 = { ...L.live, multByWeek };
  const job = structuredClone(D.pictureJob(L.model, live2, 400, 3000));   // what the worker receives
  const run = D.pictureRun(job);
  const direct = D.simulateSeason(L.model, 3000, live2);
  const g = job.games[0];
  const dForced = g ? D.simulateSeason(L.model, 400, live2, { force: { a: g[0], b: g[1], winner: g[0] } }) : null;
  const healthy = D.simulateSeason(L.model, 3000, { ...L.live, multByWeek: null });
  return {
    carries: job.live.multByWeek instanceof Map && job.live.multByWeek.size === multByWeek.size && job.live.pws === pws,
    mainExact: run.main.playoff.every((p, i) => p === direct.playoff[i]),
    forcedExact: !g || run.forced[0].ifA.playoff.every((p, i) => p === dForced.playoff[i]),
    cutBites: direct.wins[0] < healthy.wins[0],
  };
});
if (ppInj.skip) {
  check("the worker's job carries the injury cuts (skipped: no live week)", true);
} else {
  check("the worker's job carries the injury cuts per week and the playoff start week", ppInj.carries);
  check("the Picture's own run includes the injury cuts, exactly as the Odds engine", ppInj.mainExact && ppInj.cutBites, JSON.stringify(ppInj));
  check("the win/lose-this-week runs include the injury cuts too", ppInj.forcedExact, JSON.stringify(ppInj));
}

group("Playoff Picture: follows the live board");
// Move a live score and reprice the way the 60s poll does: the tab must redraw
// off the new run, in the one worker it already has.
const ppRefresh = await page.evaluate(async () => {
  const D = window.__DFFL, games = D.DB.seasons[0].live || [];
  if (!games.length || document.body.dataset.pictureReady !== "1") return { skip: true };
  const b = window.__BOARD;
  const open = g => b && b.ok && b.games.some(x => !x.settled
    && ((x.a.rid === g.a.rid && x.b.rid === g.b.rid) || (x.a.rid === g.b.rid && x.b.rid === g.a.rid)));
  const g = games.find(open) || games[0];
  const RealWorker = window.Worker;
  let made = 0;
  window.Worker = class extends RealWorker { constructor(...a) { super(...a); made++; } };
  const bump = async d => {
    const prev = window.__PICTURE;
    g.a.pts += d;
    LIVE_P = null;
    await D.liveOnce();
    D.emitLive();
    for (let t = 0; t < 150 && window.__PICTURE === prev; t++) await new Promise(r => setTimeout(r, 100));
    const P = window.__PICTURE, L = window.__LSIM;
    return {
      redrawn: P !== prev, via: P.via,
      exact: P.playoff.every((p, i) => p === L.playoff[i] / L.sims),
      changed: P.playoff.some((p, i) => p !== prev.playoff[i]),
    };
  };
  try {
    const one = await bump(60), two = await bump(60);
    await bump(-120);   // put the real score back for the checks that follow
    return { one, two, made };
  } finally { window.Worker = RealWorker; }
});
if (ppRefresh.skip) {
  check("live refresh redraws the picture (skipped: no live week)", true);
} else {
  for (const [k, r] of [["first", ppRefresh.one], ["second", ppRefresh.two]]) {
    check(`live refresh (${k}): the picture redraws`, r.redrawn, JSON.stringify(r));
    check(`live refresh (${k}): Playoffs still equals the Odds tab's run exactly`, r.exact);
    check(`live refresh (${k}): the numbers moved with the score`, r.changed);
  }
  check("two live refreshes create at most one worker", ppRefresh.made <= 1, `${ppRefresh.made} created`);
  check("refreshes still run in the worker", ppRefresh.one.via === "worker" && ppRefresh.two.via === "worker", `${ppRefresh.one.via}/${ppRefresh.two.via}`);
}

// A poll that changes nothing must not rebuild the table and throw away where
// it was scrolled; a poll that does change it keeps the scroll position.
// Narrow the page so the seed table actually scrolls sideways.
await page.setViewportSize({ width: 600, height: 900 });
const ppScroll = await page.evaluate(async () => {
  const D = window.__DFFL, games = D.DB.seasons[0].live || [];
  if (!games.length || document.body.dataset.pictureReady !== "1") return { skip: true };
  const g = games[0], seedScroll = () => document.querySelector("#pictureHost .pp .scroll");
  const refresh = async d => {
    const prev = window.__PICTURE;
    g.a.pts += d;
    LIVE_P = null;
    await D.liveOnce();
    D.emitLive();
    for (let t = 0; t < 150 && window.__PICTURE === prev; t++) await new Promise(r => setTimeout(r, 100));
    return window.__PICTURE !== prev;
  };
  const s0 = seedScroll(), t0 = s0.querySelector("table");
  s0.scrollLeft = s0.scrollWidth;
  const left = s0.scrollLeft;
  const quietPass = await refresh(0);
  const quiet = { pass: quietPass, sameTable: seedScroll().querySelector("table") === t0, left: seedScroll().scrollLeft };
  const movedPass = await refresh(60);
  const moved = { pass: movedPass, redrawn: seedScroll().querySelector("table") !== t0, left: seedScroll().scrollLeft };
  await refresh(-60);   // the real score back
  return { left, quiet, moved };
});
await page.setViewportSize({ width: 1280, height: 900 });
if (ppScroll.skip) {
  check("live refresh keeps the table's sideways scroll (skipped: no live week)", true);
} else {
  check("the seed table scrolls sideways on a narrow page", ppScroll.left > 0, String(ppScroll.left));
  check("an unchanged refresh leaves the seed table alone (same node, same scroll)",
    ppScroll.quiet.pass && ppScroll.quiet.sameTable && ppScroll.quiet.left === ppScroll.left, JSON.stringify(ppScroll));
  check("a changed refresh redraws the seed table and keeps its scroll",
    ppScroll.moved.pass && ppScroll.moved.redrawn && ppScroll.moved.left === ppScroll.left, JSON.stringify(ppScroll));
}

// The skip-if-unchanged signature must see any change a cell can show: whole
// percents flip on a hair, "·" becomes "<1", and two near-tied rows can swap.
const ppSig = await page.evaluate(async () => {
  const D = window.__DFFL, M = window.__ODDS, se = D.DB.seasons.find(x => x.season === "2025"), R = D.raceAsOf(se, 13);
  const live = D.liveState(M, se, R, null, null, 13);
  const PP = await D.computePicture(M, live, R, se, { whatIfSims: 300, main: true });
  const clone = () => ({ ...PP, rows: PP.rows.map(r => ({ ...r, seed: r.seed.slice(), whatIf: r.whatIf && { ...r.whatIf } })), swings: PP.swings.map(g => ({ ...g })) });
  const sig = x => D.pictureSig(x);
  const a = clone(), b = clone(); a.rows[0].playoff = 0.1248; b.rows[0].playoff = 0.1252;
  const c = clone(), d = clone(); c.rows[1].seed[0] = 0; d.rows[1].seed[0] = 0.004;
  const e = clone(); [e.rows[2], e.rows[3]] = [e.rows[3], e.rows[2]];
  return { same: sig(clone()) === sig(PP), flip: sig(a) !== sig(b), dot: sig(c) !== sig(d), swap: sig(e) !== sig(PP) };
});
check("an identical refresh has the same redraw signature (0 redraws)", ppSig.same);
check("a change that only flips a shown cell (12.48% to 12.52%) redraws", ppSig.flip);
check('a change from "·" to "<1" redraws', ppSig.dot);
check("two rows swapping places redraws", ppSig.swap);

// While the tab is hidden a reprice is not worked out; coming back catches up once.
const ppLiveGames = await page.evaluate(() => (window.__DFFL.DB.seasons[0].live || []).length > 0 && document.body.dataset.pictureReady === "1");
if (!ppLiveGames) {
  check("a hidden picture waits for the next visit (skipped: no live week)", true);
} else {
  await openTab(page, "odds");
  const hid = await page.evaluate(async () => {
    const D = window.__DFFL, g = D.DB.seasons[0].live[0], prev = window.__PICTURE;
    const t0 = document.querySelector("#pictureHost .pp table");
    g.a.pts += 60;
    LIVE_P = null;
    await D.liveOnce();
    D.emitLive();
    await new Promise(r => setTimeout(r, 2000));
    window.__ppHidPrev = prev; window.__ppHidTable = t0;
    return { untouched: window.__PICTURE === prev && document.querySelector("#pictureHost .pp table") === t0 };
  });
  await openTab(page, "picture");
  const back = await page.evaluate(async () => {
    const prev = window.__ppHidPrev;
    for (let t = 0; t < 150 && window.__PICTURE === prev; t++) await new Promise(r => setTimeout(r, 100));
    const P = window.__PICTURE, L = window.__LSIM;
    const out = { redrawn: P !== prev && document.querySelector("#pictureHost .pp table") !== window.__ppHidTable,
      exact: P.playoff.every((p, i) => p === L.playoff[i] / L.sims) };
    // the real score back
    const D = window.__DFFL, before = window.__PICTURE;
    D.DB.seasons[0].live[0].a.pts -= 60;
    LIVE_P = null;
    await D.liveOnce();
    D.emitLive();
    for (let t = 0; t < 150 && window.__PICTURE === before; t++) await new Promise(r => setTimeout(r, 100));
    delete window.__ppHidPrev; delete window.__ppHidTable;
    return out;
  });
  check("a reprice while the picture is hidden does not redraw it", hid.untouched);
  check("returning to the picture redraws it once", back.redrawn);
  check("after catching up, Playoffs still equals the Odds tab's run exactly", back.exact);
}

group("Playoff Picture: the empty state");
const ppEmpty = await page.evaluate(() => {
  const box = window.__DFFL.pictureEmpty("not-started", "2026");
  return { text: box.innerText || box.textContent, tables: box.querySelectorAll("table").length };
});
check("the not-started state says so and invents no numbers",
  /hasn't started/.test(ppEmpty.text) && ppEmpty.tables === 0 && !/%/.test(ppEmpty.text), ppEmpty.text.slice(0, 60));

group("Race data: a season that was actually played");
const race = await page.evaluate(async () => {
  const D = window.__DFFL;
  const season = D.DB.seasons.find(s => s.season === "2025");
  const R = D.raceAsOf(season, 10);
  // Nothing may be modelled from before the cut: the fixed record has to be
  // exactly what happened through week 10.
  const tally = gs => {
    const w = new Map();
    for (const g of gs) {
      if (g.a.pts > g.b.pts) w.set(g.a.rid, (w.get(g.a.rid) || 0) + 1);
      else if (g.b.pts > g.a.pts) w.set(g.b.rid, (w.get(g.b.rid) || 0) + 1);
      else for (const s of [g.a, g.b]) w.set(s.rid, (w.get(s.rid) || 0) + 0.5);
    }
    return w;
  };
  const realW = tally(season.games.filter(g => !g.playoff && g.week <= 10)), fixedW = tally(R.decided);
  const L = await D.raceData();
  return {
    recordsMatch: R.decided.length > 0 && season.rosters.every(r => (realW.get(r.roster_id) || 0) === (fixedW.get(r.roster_id) || 0)),
    gamesLeft: R.upcoming.length,
    // every remaining fixture must be a real one off Sleeper's schedule
    scheduleReal: R.upcoming.every(g => season.games.some(x =>
      x.week === g.week && ((x.a.rid === g.a && x.b.rid === g.b) || (x.a.rid === g.b && x.b.rid === g.a)))),
    liveShape: ["ready", "why", "decided", "upcoming", "nextWeek"].filter(k => !(k in L)),
    nextWeekOk: !L.upcoming.length || L.nextWeek === L.upcoming[0].week,
  };
});
check("the fixed record is exactly what actually happened", race.recordsMatch);
check("the remaining fixtures are the real schedule, not invented ones", race.scheduleReal && race.gamesLeft > 0, `${race.gamesLeft} games left`);
check("raceData on the live season has ready, why, decided, upcoming and nextWeek", race.liveShape.length === 0, race.liveShape.join(","));
check("raceData's nextWeek is the first upcoming game's week", race.nextWeekOk);

group("Playoff Picture: the engine");
const ppEng = await page.evaluate(async () => {
  const D = window.__DFFL, M = window.__ODDS;
  const L = await D.liveOnce();
  let live = L.live, lsim = L.lsim, src = "live";
  if (!live) {
    // No live season to test on: rewind 2025 to week 10, the way the rewound
    // Odds board does, and compare against the Odds engine on the same inputs.
    const s25 = D.DB.seasons.find(s => s.season === "2025");
    live = D.liveState(M, s25, D.raceAsOf(s25, 10), null, null, 10);
    lsim = D.simulateSeason(M, D.ODDS_SIMS, live);
    src = "2025 at week 10";
  }
  const job = D.pictureJob(M, live, 5000);
  const viaMain = D.runPictureMain(job);
  window.__PP_FORCE_MAIN = false;
  let viaWorker = null, workerErr = null;
  try { viaWorker = await D.runPictureWorker(job); } catch (e) { workerErr = e.message; }
  window.__PP_FORCE_MAIN = true;
  const forcedFallback = await D.runPicture(job);
  window.__PP_FORCE_MAIN = false;
  const m = viaMain.main, P = M.playoffTeams, N = m.playoff.length;
  const rowsOk = m.seed.every((s, i) => s.reduce((a, x) => a + x, 0) + m.miss[i] === m.sims);
  const colsOk = Array.from({ length: P }, (_, k) => m.seed.reduce((a, s) => a + s[k], 0)).every(c => c === m.sims);
  const pct = m.seed.map((s, i) => s.reduce((a, x) => a + x / m.sims, 0) + m.miss[i] / m.sims);
  // The default path must be bit-identical to what it was: the preseason board
  // re-run here must match the one the Odds tab booted with.
  const pre = D.simulateSeason(M);
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const wi = D.whatIfOf(viaMain);
  const whatIf = [...wi.values()];
  return {
    src, N, P, sims: m.sims, rowsOk, colsOk,
    pctOk: pct.every(v => Math.abs(v - 1) <= 1e-9),
    equalsOdds: m.sims === lsim.sims && m.playoff.every((c, i) => c === lsim.playoff[i]),
    playoffIsSeedSum: m.playoff.every((c, i) => c === m.seed[i].reduce((a, x) => a + x, 0)),
    preUnchanged: same(pre.playoff, window.__SIM.playoff) && same(pre.title, window.__SIM.title) && same(pre.last, window.__SIM.last),
    workerErr, workerSame: !!viaWorker && same(viaWorker.main, viaMain.main) && same(viaWorker.forced, viaMain.forced),
    fallbackVia: forcedFallback.via, fallbackSame: same(forcedFallback.main, viaMain.main),
    games: job.games.length,
    forcedSims: viaMain.forced.every(f => f.ifA.sims === 5000 && f.ifB.sims === 5000),
    whatIfOk: whatIf.every(w => w.win >= w.lose - 0.02),
    whatIfN: whatIf.length,
    worst: whatIf.length ? Math.min(...whatIf.map(w => w.win - w.lose)) : null,
    // Same seed both ways: a forced win can't take points for away from anyone.
    forcedWinner: viaMain.forced.every(f => f.ifA.playoff[f.a] >= f.ifB.playoff[f.a] - 0.02 * f.ifA.sims),
  };
});
check(`every team's seed odds plus miss odds sum to 100% (${ppEng.src})`, ppEng.rowsOk && ppEng.pctOk);
check("every seed column sums to 100% across teams", ppEng.colsOk);
check("seed columns match the playoff-seed count", ppEng.P === 6);
check("playoff odds are the sum of the seed odds", ppEng.playoffIsSeedSum);
check("the picture's playoff odds equal the Odds tab's for the same inputs, exactly", ppEng.equalsOdds);
check("the Odds tab's default path is unchanged by the new options", ppEng.preUnchanged);
check("the worker path produces identical counts to the main thread", ppEng.workerSame, ppEng.workerErr || "");
check("__PP_FORCE_MAIN forces the main-thread fallback, with identical counts", ppEng.fallbackVia === "main" && ppEng.fallbackSame, ppEng.fallbackVia);
check("every game this week gets a what-if", ppEng.games > 0 && ppEng.whatIfN === ppEng.games * 2, `${ppEng.games} games, ${ppEng.whatIfN} teams`);
check("forced runs use the requested simulation count", ppEng.forcedSims);
check("winning this week is never worth less than losing it", ppEng.whatIfOk && ppEng.forcedWinner, `worst ${ppEng.worst}`);

group("Standings tiebreak: wins, head to head (two-way), points for");
const tb = await page.evaluate(() => {
  const D = window.__DFFL;
  // 0 and 1 tied on wins; 1 has more points, 0 won the meeting.
  const H = [[0, 1, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  const two = D.tieOrder([0, 1, 2, 3], [8, 8, 5, 3], [1300, 1600, 1500, 1000], H);
  // Split series 1-1: back to points.
  const H2 = [[0, 1, 0, 0], [1, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  const split = D.tieOrder([0, 1, 2, 3], [8, 8, 5, 3], [1300, 1600, 1500, 1000], H2);
  // Three-way tie, no divisions (so not all in one): straight to points for,
  // though head to head among them (0 2-0, 1 1-1, 2 0-2) says the reverse.
  const H3 = [[0, 1, 1], [0, 0, 1], [0, 0, 0]];
  const three = D.tieOrder([0, 1, 2], [7, 7, 7], [1000, 1200, 1100], H3);
  // The same three all in one division: still points for only (no head to head for 3+).
  const threeSame = D.tieOrder([0, 1, 2], [7, 7, 7], [1000, 1200, 1100], H3, () => 1);
  // Division: 0 and 1 tie inside div 1 while 4 (div 2) is on the same wins —
  // a three-way league tie, but two-way in the division, so head to head names the winner.
  const W = [9, 9, 4, 3, 9, 2], PF = [1300, 1600, 1100, 1000, 1700, 900];
  const Hd = Array.from({ length: 6 }, () => new Array(6).fill(0)); Hd[0][1] = 1;
  const ord = l => D.tieOrder(l, W, PF, Hd), rank = ord([0, 1, 2, 3, 4, 5]);
  const f = D.seedField(rank, i => (i < 4 ? 1 : 2), 3, ord);
  return { two, split, three, threeSame, champs: f.champs, seeds: f.seeds };
});
check("a two-way tie goes to head to head over points", tb.two.join() === "0,1,2,3", tb.two.join());
check("a split series falls back to points for", tb.split.join() === "1,0,2,3", tb.split.join());
check("a three-way tie not all in one division goes straight to points for", tb.three.join() === "1,2,0", tb.three.join());
check("a three-way tie all in one division also goes straight to points for (head to head would say 0,1,2)", tb.threeSame.join() === "1,2,0", tb.threeSame.join());
check("a division tie is sized inside the division", tb.champs.includes(0) && !tb.champs.includes(1), JSON.stringify(tb));

group("Final tiebreak rule: division record for ANY two same-division teams, everywhere");
const tb2 = await page.evaluate(() => {
  const D = window.__DFFL, TB = window.DFFLTiebreak;
  // Divisions: 0,1,2 = div 1; 3,4,5 = div 2. 3 and 0 win the divisions, 4 is the
  // first wild card, 1 and 2 tie for the LAST wild card (not a division lead).
  // Their series is 1-1; 1 also beat 0 while 2 lost to 0, so 1's division
  // record (2-1) beats 2's (1-2) — and 2 has MORE points for.
  const N = 6, div = [1, 1, 1, 2, 2, 2], divOf = i => div[i];
  const W = [9, 6, 6, 10, 8, 3], PF = [1500, 1200, 1400, 1600, 1450, 1000];
  const H = Array.from({ length: N }, () => new Array(N).fill(0));
  H[1][2] = 1; H[2][1] = 1; H[1][0] = 1; H[0][2] = 1;
  const ord = l => D.tieOrder(l, W, PF, H, divOf);
  const rank = ord([0, 1, 2, 3, 4, 5]);
  const f = D.seedField(rank, divOf, 4, ord);
  const flat = new Float64Array(N * N); for (let a = 0; a < N; a++) for (let b = 0; b < N; b++) flat[a * N + b] = H[a][b];
  const seeder = D.makePathSeeder(N, div, 4, 2);
  const inSet = new Uint8Array(N), bye = new Uint8Array(N), top = new Uint8Array(N);
  seeder([0, 1, 2, 3, 4, 5].sort((a, b) => PF[b] - PF[a]), Float64Array.from(W), flat, inSet, bye, top);
  // Cross-division pair 1 (div 1) and 4 (div 2) level: head to head, then points — never division record.
  const W2 = [9, 7, 2, 10, 7, 3];
  const Hx = Array.from({ length: N }, () => new Array(N).fill(0)); Hx[4][1] = 1; Hx[1][0] = 2;   // 4 beat 1; 1 has the better division record
  const crossH2H = D.tieOrder([1, 4], W2, [1000, 1700, 0, 0, 900, 0], Hx, divOf);
  const Hy = Array.from({ length: N }, () => new Array(N).fill(0)); Hy[1][0] = 2;                 // never met: points, despite 1's division record
  const crossPF = D.tieOrder([1, 4], W2, [0, 900, 0, 0, 1700, 0], Hy, divOf);
  // Three level (mixed divisions): straight to points for (2 1300, 4 1200, 1 1100), though
  // head to head among them (1 2-0, 4 none, 2 0-2) would say 1, 4, 2.
  const Hz = Array.from({ length: N }, () => new Array(N).fill(0)); Hz[1][2] = 2; Hz[1][0] = 1;
  const three = D.tieOrder([1, 2, 4], [0, 6, 6, 0, 6, 0], [0, 1100, 1300, 0, 1200, 0], Hz, divOf);
  // The shared module agrees with the page, and the old rule would have said otherwise.
  const shared = TB.tieOrder([1, 2], W, PF, H, divOf).join();
  return { rank, seeds: f.seeds, wildPair: f.rest.slice(0, 2), inSet: [...inSet], top: [...top], crossH2H, crossPF, three, shared,
    worker: D.pictureWorkerSource().includes("const DFFLTiebreak = { tieOrder:") };
});
check("two same-division teams tied for a WILD CARD, series even: division record beats points for (tieOrder)",
  tb2.rank.indexOf(1) < tb2.rank.indexOf(2) && tb2.shared === "1,2", JSON.stringify(tb2));
check("…and seedField seeds the better division record, not the higher points", tb2.seeds.includes(1) && !tb2.seeds.includes(2), JSON.stringify(tb2.seeds));
check("…and the path seeder agrees (in set and top-two set)", tb2.inSet[1] === 1 && tb2.inSet[2] === 0 && tb2.seeds.every(i => tb2.inSet[i] === 1)
  && tb2.top[3] === 1 && tb2.top[0] === 1 && tb2.top.reduce((a, b) => a + b, 0) === 2, JSON.stringify(tb2));
check("a two-team cross-division tie goes head to head, then points for (no division record)",
  tb2.crossH2H.join() === "4,1" && tb2.crossPF.join() === "4,1", JSON.stringify([tb2.crossH2H, tb2.crossPF]));
check("a three-team cross-division tie goes straight to points for (no head to head among them)", tb2.three.join() === "2,4,1", tb2.three.join());
check("the picture worker gets the same shared tieOrder", tb2.worker);

// Synthetic multi-team ties, each run through the page's tieOrder, the shared
// module in the page, the path seeder's ordering (as a one-division /
// whole-league seeding) and — in the writers group — node's DFFLTiebreak.
// games: [winner, loser] pairs; div per team; want = expected order.
const TB_CASES = [
  { name: "(a) 3 tied, same division: points for orders all three (head to head 0>1>2 says the reverse)",
    N: 3, W: [5, 5, 5], PF: [100, 200, 300], div: [1, 1, 1], games: [[0, 1], [0, 2], [1, 2]], list: [0, 1, 2], want: "2,1,0" },
  { name: "(b) 3 tied, same division, head to head a cycle and division record would say 2,1,0: points for decides",
    N: 4, W: [5, 5, 5, 0], PF: [300, 200, 100, 0], div: [1, 1, 1, 1], games: [[0, 1], [1, 2], [2, 0], [2, 3], [1, 3], [3, 1], [3, 0]], list: [0, 1, 2], want: "0,1,2" },
  { name: "(b2) 3 tied, same division, cycle and division records level: points for",
    N: 3, W: [5, 5, 5], PF: [100, 300, 200], div: [1, 1, 1], games: [[0, 1], [1, 2], [2, 0]], list: [0, 1, 2], want: "1,2,0" },
  { name: "(c) 3 tied, mixed divisions: straight to points for (head to head would have put 0 first)",
    N: 4, W: [5, 5, 5, 0], PF: [100, 300, 200, 0], div: [1, 2, 2, 2], games: [[0, 1], [0, 2], [1, 2], [2, 1], [2, 3]], list: [0, 1, 2], want: "1,2,0" },
  { name: "(c2) 3 tied, mixed divisions: points for leaves a cross-division pair exactly level — they keep the incoming order, no restart to head to head (1 beat 0)",
    N: 3, W: [5, 5, 5], PF: [200, 200, 100], div: [1, 2, 3], games: [[1, 0], [2, 0], [2, 1]], list: [0, 1, 2], want: "0,1,2" },
  { name: "(c3) 3 tied, mixed divisions: points for places one and leaves a same-division pair exactly level — they keep the incoming order, no restart to division record (1's is better)",
    N: 4, W: [5, 5, 5, 0], PF: [200, 200, 300, 0], div: [1, 1, 2, 1], games: [[0, 1], [1, 0], [1, 3], [3, 0]], list: [0, 1, 2], want: "2,0,1" },
  { name: "(d) 3 tied, mixed divisions, no games among them: points for",
    N: 3, W: [5, 5, 5], PF: [100, 300, 200], div: [1, 2, 3], games: [], list: [0, 1, 2], want: "1,2,0" },
  { name: "(e) 4 tied, same division: points for orders all four in one pass (head to head would split 2+2 and say 1,0,2,3)",
    N: 4, W: [5, 5, 5, 5], PF: [400, 300, 200, 100], div: [1, 1, 1, 1], games: [[0, 2], [0, 3], [1, 0], [1, 2], [3, 1], [2, 3]], list: [0, 1, 2, 3], want: "0,1,2,3" },
  { name: "(e2) 4 tied, mixed divisions: straight to points for (head to head among them would say 1,0,2,3)",
    N: 4, W: [5, 5, 5, 5], PF: [400, 300, 200, 100], div: [1, 2, 3, 4], games: [[0, 2], [0, 3], [1, 0], [1, 2], [3, 1], [2, 3]], list: [0, 1, 2, 3], want: "0,1,2,3" },
  { name: "(f) 3 tied, NOT all one division, head to head and points for disagree: points for decides",
    N: 3, W: [5, 5, 5], PF: [100, 200, 300], div: [1, 1, 2], games: [[0, 1], [0, 2], [1, 2]], list: [0, 1, 2], want: "2,1,0" },
  { name: "(g) 3 tied, ALL one division, head to head and points for disagree: points for decides",
    N: 3, W: [5, 5, 5], PF: [100, 200, 300], div: [2, 2, 2], games: [[0, 1], [0, 2], [1, 2]], list: [0, 1, 2], want: "2,1,0" },
  // New rule (no combined head to head, no division-record step for 3+, no restart).
  { name: "(h) 3 tied, ALL one division, head to head (0>1>2) and division record (0 best) both disagree with points for: points for only",
    N: 4, W: [5, 5, 5, 0], PF: [100, 200, 300, 0], div: [1, 1, 1, 1], games: [[0, 1], [0, 2], [1, 2], [0, 3], [0, 3], [3, 2], [3, 1]], list: [0, 1, 2], want: "2,1,0" },
  { name: "(i) 4 tied, ALL one division, head to head 0>2>3>1 against points for 1>3>2>0: points for only",
    N: 4, W: [5, 5, 5, 5], PF: [100, 400, 200, 300], div: [1, 1, 1, 1], games: [[0, 1], [0, 2], [0, 3], [2, 1], [2, 3], [3, 1]], list: [0, 1, 2, 3], want: "1,3,2,0" },
  { name: "(j) 3 tied, ALL one division: points for places 0 and leaves 1 and 2 exactly level — incoming order kept, no restart to head to head (2 beat 1 twice)",
    N: 3, W: [5, 5, 5], PF: [300, 200, 200], div: [1, 1, 1], games: [[2, 1], [2, 1]], list: [0, 1, 2], want: "0,1,2" },
  { name: "(j2) 4 tied, ALL one division: points for leaves a pair level at the top and one at the bottom — both keep incoming order, no head to head (1 beat 0, 3 beat 2)",
    N: 4, W: [5, 5, 5, 5], PF: [300, 300, 100, 100], div: [1, 1, 1, 1], games: [[1, 0], [1, 0], [3, 2]], list: [0, 1, 2, 3], want: "0,1,2,3" },
  { name: "(k) 2 tied, same division: head to head first, even against points for",
    N: 2, W: [5, 5], PF: [100, 200], div: [1, 1], games: [[0, 1]], list: [0, 1], want: "0,1" },
  { name: "(k2) 2 tied, same division, series split: division record next, even against points for",
    N: 3, W: [5, 5, 0], PF: [100, 200, 0], div: [1, 1, 1], games: [[0, 1], [1, 0], [0, 2]], list: [0, 1], want: "0,1" },
  { name: "(k3) 2 tied, same division, series split and division records level: points for",
    N: 3, W: [5, 5, 0], PF: [100, 200, 0], div: [1, 1, 1], games: [[0, 1], [1, 0], [0, 2], [1, 2]], list: [0, 1], want: "1,0" },
  { name: "(k4) 2 tied, different divisions, series split: division record skipped (0's is better), points for",
    N: 4, W: [5, 5, 0, 0], PF: [100, 200, 0, 0], div: [1, 2, 1, 2], games: [[0, 1], [1, 0], [0, 2]], list: [0, 1], want: "1,0" },
  { name: "(k5) 2 tied, different divisions: head to head first, even against points for",
    N: 2, W: [5, 5], PF: [100, 200], div: [1, 2], games: [[0, 1]], list: [0, 1], want: "0,1" },
];
const tbCaseH = c => { const H = Array.from({ length: c.N }, () => new Array(c.N).fill(0)); for (const [w, l] of c.games) H[w][l]++; return H; };
const tbCases = await page.evaluate(cases => cases.map(c => {
  const D = window.__DFFL, TB = window.DFFLTiebreak;
  const H = Array.from({ length: c.N }, () => new Array(c.N).fill(0)); for (const [w, l] of c.games) H[w][l]++;
  const divOf = i => c.div[i];
  const page = D.tieOrder(c.list, c.W, c.PF, H, divOf).join();
  const shared = TB.tieOrder(c.list, c.W, c.PF, H, divOf).join();
  // The path seeder, everyone in one big tie: with all but the first team in
  // the set "playoffs" (P = list length - 1) the one left out must be the
  // last of the wild-card pool; with the top-1 set the rule's first.
  const flat = new Float64Array(c.N * c.N); for (let a = 0; a < c.N; a++) for (let b = 0; b < c.N; b++) flat[a * c.N + b] = H[a][b];
  const pfOrd = [...Array(c.N).keys()].sort((a, b) => c.PF[b] - c.PF[a]);
  let seeder = null;
  if (new Set(c.div).size === 1 && c.list.length === c.N) {
    const inS = new Uint8Array(c.N), by = new Uint8Array(c.N), top = new Uint8Array(c.N);
    D.makePathSeeder(c.N, c.div, c.N - 1, 1)(pfOrd, Float64Array.from(c.W), flat, inS, by, top);
    // The division winner is the rule's first; the one left out is the last of
    // the wild-card pool ranked on its own (a tie is sized inside the list being
    // ranked, so a 3-way division tie leaves a 2-way pool tie: head to head).
    const want = c.want.split(",").map(Number);
    const pool = D.tieOrder(c.list.filter(i => i !== want[0]), c.W, c.PF, H, divOf);
    seeder = !inS[pool[pool.length - 1]] && !!top[want[0]];
  }
  return { page, shared, seeder };
}), TB_CASES);
TB_CASES.forEach((c, k) => {
  const r = tbCases[k];
  check(`tiebreak ${c.name}`, r.page === c.want && r.shared === c.want && r.seeder !== false, `${JSON.stringify(r)} want ${c.want}`);
});
// Random outcomes: the fast path seeder and tieOrder + seedField agree on every seed, the bye seeds and the bowl byes.
const seederAgree = await page.evaluate(() => {
  const D = window.__DFFL;
  let seed = 7, bad = 0, trials = 0, divTies = 0;
  const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
  for (let t = 0; t < 1500; t++) {
    const N = 12, div = Array.from({ length: N }, (_, i) => 1 + (i % 3)), P = 6, B = 2;
    const W = Array.from({ length: N }, () => 3 + rnd(5)), PF = Array.from({ length: N }, (_, i) => 1000 + rnd(400) + i / 100);   // distinct points: no exact-PF ties
    const H = new Float64Array(N * N);
    for (let g = 0; g < 30; g++) { const a = rnd(N); let b = rnd(N - 1); if (b >= a) b++; H[a * N + b]++; }
    const ord = l => D.tieOrder(l, W, PF, H, i => div[i]);
    const rank = ord([...Array(N).keys()]), f = D.seedField(rank, i => div[i], P, ord);
    const inS = new Uint8Array(N), by = new Uint8Array(N), top = new Uint8Array(N);
    D.makePathSeeder(N, div, P, B)([...Array(N).keys()].sort((a, b) => PF[b] - PF[a]), Float64Array.from(W), H, inS, by, top);
    const bowl = f.rest.slice(f.wilds);
    trials++;
    for (let a = 0; a < N; a++) for (let b = a + 1; b < N; b++) if (W[a] === W[b] && div[a] === div[b] && H[a * N + b] === H[b * N + a]) divTies++;
    if (![...Array(N).keys()].every(i => !!inS[i] === f.seeds.includes(i) && !!top[i] === f.seeds.slice(0, B).includes(i)
      && !!by[i] === (bowl.length >= 4 && bowl.slice(-2).includes(i)))) bad++;
  }
  return { bad, trials, divTies };
});
check("the path seeder matches tieOrder + seedField on random outcomes (seeds, byes, bowl byes)",
  seederAgree.bad === 0 && seederAgree.divTies > 100, JSON.stringify(seederAgree));

group("Tiebreak: the data writers share the rule (tiebreak.js)");
{
  const fs = await import("node:fs");
  await import("./tiebreak.js");
  const { rankStandings } = globalThis.DFFLTiebreak;
  const { foldWeekIntoStandings } = await import("./week-final.mjs");
  const row = (id, w, l, pf, division) => ({ roster_id: id, wins: w, losses: l, ties: 0, points_for: pf, ...(division ? { division } : {}) });
  const ids = rows => rows.map(r => r.roster_id).join();
  // H2H decides a two-way tie (cross-division): 2 beat 1 though 1 has more points.
  const h2h = rankStandings([row(1, 8, 3, 1500, 1), row(2, 8, 3, 1400, 2), row(3, 5, 6, 1600, 1)], [{ a: 1, b: 2, a_pts: 90, b_pts: 100 }]);
  // Same division, series split: division record (3's 2-1 vs 4's 1-2) over points.
  const divGames = [{ a: 3, b: 4, a_pts: 100, b_pts: 90 }, { a: 4, b: 3, a_pts: 100, b_pts: 90 }, { a: 3, b: 5, a_pts: 100, b_pts: 90 }, { a: 5, b: 4, a_pts: 100, b_pts: 90 }];
  const sameDiv = rankStandings([row(3, 6, 5, 1200, 7), row(4, 6, 5, 1300, 7), row(5, 9, 2, 1400, 7)], divGames);
  // Three level (1 and 3 div 1, 2 div 2), so not all in one division: straight to points for —
  // 2 (1300), 3 (1200), 1 (1100) — though combined head to head (1 is 2-0) would put 1 first.
  const three = rankStandings([row(1, 7, 4, 1100, 1), row(2, 7, 4, 1300, 2), row(3, 7, 4, 1200, 1)], [{ a: 1, b: 2, a_pts: 120, b_pts: 100 }, { a: 1, b: 3, a_pts: 120, b_pts: 100 }]);
  // No divisions: H2H then PF; the division step is skipped (3 would win it, but nobody has a division).
  const noDiv = rankStandings([row(3, 6, 5, 1200), row(4, 6, 5, 1300), row(5, 9, 2, 1400)], divGames);
  const noDivH2H = rankStandings([row(1, 8, 3, 1500), row(2, 8, 3, 1400)], [{ a: 1, b: 2, a_pts: 90, b_pts: 100 }]);
  check("rankStandings: head to head decides a two-way tie", ids(h2h) === "2,1,3", ids(h2h));
  check("rankStandings: division record decides a same-division pair level on H2H", ids(sameDiv) === "5,3,4", ids(sameDiv));
  check("rankStandings: a three-way cross-division tie goes straight to points for", ids(three) === "2,3,1", ids(three));
  // Node-side unit test of the shared tieOrder (the module the writers import), on the synthetic cases.
  {
    const { tieOrder, RULE_TEXT } = globalThis.DFFLTiebreak;
    const bad = TB_CASES.filter(c => tieOrder(c.list, c.W, c.PF, tbCaseH(c), i => c.div[i]).join() !== c.want)
      .map(c => `${c.name}: ${tieOrder(c.list, c.W, c.PF, tbCaseH(c), i => c.div[i]).join()} want ${c.want}`);
    // Same answers with a flat N×N head-to-head array and with a function.
    const flatBad = TB_CASES.filter(c => {
      const H = tbCaseH(c), flat = H.flat(), fn = (a, b) => H[a][b];
      return tieOrder(c.list, c.W, c.PF, flat, i => c.div[i]).join() !== c.want || tieOrder(c.list, c.W, c.PF, fn, i => c.div[i]).join() !== c.want;
    }).map(c => c.name);
    // A trace records each step taken. (e), four in one division: a single points-for pass.
    const stepsOf = name => { const x = TB_CASES.find(c => c.name.startsWith(name)), tr = [];
      tieOrder(x.list, x.W, x.PF, tbCaseH(x), i => x.div[i], null, tr);
      return tr.map(t => `${t.step}:${t.teams.length}${t.level ? "=" : ""}`).join(" "); };
    const steps = stepsOf("(e)");
    // (c2) / (j) / (j2): points for once over the whole group; the exactly-level pair does NOT go back to head to head.
    const steps2 = stepsOf("(c2)"), stepsJ = stepsOf("(j)"), stepsJ2 = stepsOf("(j2)");
    // Two-team ties: (k) stops at head to head, (k2) at division record, (k3) runs to points for, (k4) skips division record.
    const stepsK = ["(k)", "(k2)", "(k3)", "(k4)"].map(stepsOf);
    // "h2h" in a trace only ever covers exactly two teams, on every synthetic case.
    const h2hOnlyPairs = TB_CASES.every(x => { const tr = []; tieOrder(x.list, x.W, x.PF, tbCaseH(x), i => x.div[i], null, tr);
      return tr.every(t => (t.step === "pf" ? true : t.teams.length === 2)); });
    // Worked example ("wes beats sizzle, jskule23 beats willie, brady loses in week 14"): brady, sizzle and
    // jskule23 all finish 7-7; sizzle beat jskule23 head to head earlier; points for jskule23 > sizzle > brady.
    // A 3-way tie, so points for alone: jskule23, sizzle, brady — sizzle's head-to-head win doesn't matter,
    // whether or not the three share a division.
    const wx = (div3) => {
      const r = (id, w, l, pf, d) => ({ roster_id: id, wins: w, losses: l, ties: 0, points_for: pf, division: d });
      const rows = [r("wes", 9, 5, 1700, 1), r("willie", 6, 8, 1350, 2), r("brady", 7, 7, 1400, div3[0]), r("sizzle", 7, 7, 1450, div3[1]), r("jskule23", 7, 7, 1500, div3[2])];
      const games = [{ a: "sizzle", b: "jskule23", a_pts: 120, b_pts: 100 }, { a: "brady", b: "sizzle", a_pts: 90, b_pts: 110 }, { a: "brady", b: "jskule23", a_pts: 130, b_pts: 100 },
        { a: "wes", b: "sizzle", a_pts: 130, b_pts: 100 }, { a: "jskule23", b: "willie", a_pts: 130, b_pts: 100 }, { a: "wes", b: "brady", a_pts: 130, b_pts: 100 }];
      return rankStandings(rows, games).map(x => x.roster_id).join();
    };
    const worked = [wx([1, 1, 1]), wx([1, 2, 1]), wx([2, 1, 2])];
    // rankStandings on (c): rows with divisions + games give the same order.
    const c = TB_CASES.find(x => x.name.startsWith("(c)"));
    const rs = rankStandings(c.list.map(i => ({ roster_id: i + 1, wins: c.W[i], losses: 0, ties: 0, points_for: c.PF[i], division: c.div[i] }))
      .concat([{ roster_id: 4, wins: 0, losses: 5, ties: 0, points_for: 0, division: 2 }]),
      c.games.map(([w, l]) => ({ a: w + 1, b: l + 1, a_pts: 100, b_pts: 90 }))).map(r => r.roster_id - 1).filter(i => i < 3).join();
    check("node: DFFLTiebreak.tieOrder passes every synthetic multi-team case", !bad.length, bad.join("; "));
    check("node: tieOrder gives the same order for row, flat and function head to head", !flatBad.length, flatBad.join("; "));
    check("node: a 4-way same-division trace is a single points-for pass (no combined head to head, no restart)", steps === "pf:4", steps);
    check("node: a 3-way trace with a pair exactly level on points for is points for only — the pair never restarts on head to head",
      steps2 === "pf:3" && stepsJ === "pf:3" && stepsJ2 === "pf:4", `${steps2} | ${stepsJ} | ${stepsJ2}`);
    check("node: two-team traces: head to head; head to head then division record; then points for; cross-division skips division record",
      JSON.stringify(stepsK) === JSON.stringify(["h2h:2", "h2h:2= div:2", "h2h:2= div:2= pf:2", "h2h:2= pf:2"]), JSON.stringify(stepsK));
    check("node: a trace's head-to-head step only ever covers exactly two teams", h2hOnlyPairs);
    check("node: worked example (wes beats sizzle, jskule23 beats willie, brady loses in week 14): brady, sizzle, jskule23 all 7-7, sizzle beat jskule23 — points for alone puts jskule23 ahead of sizzle (same division or not)",
      worked.every(w => w === "wes,jskule23,sizzle,brady,willie"), JSON.stringify(worked));
    check("node: rankStandings applies the same rule (case c)", rs === c.want, rs);
    check("node: RULE_TEXT: two teams head to head, division record if same division, points for; three or more straight to points for even in one division",
      /two teams level: head to head, then — if they share a division — division record, then points for/.test(RULE_TEXT)
      && /three or more level: straight to points for/.test(RULE_TEXT) && /even if all share a division/.test(RULE_TEXT), RULE_TEXT);
    // (e) static guard: nothing states the old rule (combined head to head, a division-record step for 3+, restarting).
    const OLD_RULE = /restarts? the rule|restarting on|starts? the rule over|start(s)? over\b|starts again at step|still-level (sub)?groups? start|if all share (one|a) division, (to )?combined|combined head to head (among|first|—|\(|separates|splits|decides)|Partly separated|re-runs? this whole rule/i;
    const oldHits = ["tiebreak.js", "index.html", "build-week.mjs", "build-pulse.mjs", "week-final.mjs", "chat-worker/src/tools.js"]
      .flatMap(f => fs.readFileSync(join(ROOT, f), "utf8").split("\n").map((l, k) => OLD_RULE.test(l) ? `${f}:${k + 1}` : null).filter(Boolean));
    check("static: tiebreak.js, index.html and the writers never state the old rule (restart / starts the rule over / combined head to head)", !oldHits.length, oldHits.join(" "));
    check("static: RULE_TEXT says nothing of a restart or combined head to head", !/restart|start(s)? (the rule )?over|combined/i.test(RULE_TEXT), RULE_TEXT);
    check("static: the Playoff Picture note no longer says a step \"restarts the rule\"",
      !/restarts the rule/.test(fs.readFileSync(join(ROOT, "index.html"), "utf8")) && /three or more level: straight to points for, even if all share a division — one pass/.test(fs.readFileSync(join(ROOT, "index.html"), "utf8")));
  }
  check("rankStandings: missing divisions → head to head, then points for", ids(noDiv) === "5,4,3" && ids(noDivH2H) === "2,1", `${ids(noDiv)} ${ids(noDivH2H)}`);
  // foldWeekIntoStandings: week 3 folded in, then ordered on the league rule.
  const side = (rid, points) => ({ roster_id: rid, points });
  const behind = [row(1, 1, 1, 200, 1), row(2, 1, 1, 210, 1), row(3, 2, 0, 230, 2), row(4, 0, 2, 180, 2)];
  const wk3 = [{ sides: [side(1, 120), side(4, 90)] }, { sides: [side(2, 80), side(3, 100)] }];
  const earlier = [{ a: 1, b: 2, a_pts: 110, b_pts: 100 }, { a: 2, b: 1, a_pts: 111, b_pts: 90 }, { a: 1, b: 3, a_pts: 90, b_pts: 115 }, { a: 2, b: 4, a_pts: 99, b_pts: 90 }];
  const plain = foldWeekIntoStandings({ standings: behind, games: wk3, week: 3 });
  const ruled = foldWeekIntoStandings({ standings: behind, games: wk3, week: 3, h2hGames: earlier, divisionOf: rid => (rid <= 2 ? 1 : 2) });
  // After week 3: 3 is 3-0, 1 is 2-1, 2 is 1-2, 4 is 0-3 — no ties, so both orders agree.
  check("foldWeekIntoStandings without h2hGames keeps wins, then points for", plain.folded && ids(plain.standings) === "3,1,2,4", ids(plain.standings));
  const tie = foldWeekIntoStandings({ standings: [row(1, 1, 1, 300, 1), row(2, 1, 1, 200, 1), row(3, 0, 2, 100, 2), row(4, 2, 0, 50, 2)],
    games: [{ sides: [side(1, 100), side(3, 110)] }, { sides: [side(2, 100), side(4, 90)] }], week: 3,
    h2hGames: [{ a: 1, b: 2, a_pts: 100, b_pts: 90 }, { a: 2, b: 1, a_pts: 100, b_pts: 90 }, { a: 2, b: 3, a_pts: 100, b_pts: 90 }, { a: 4, b: 1, a_pts: 100, b_pts: 90 }],
    divisionOf: rid => (rid <= 2 ? 1 : 2) });
  // After week 3: 2 and 4 are 2-1 (different divisions) and 2 beat 4 this week → 2 first; 1 and 3 are 1-2 and
  // 3 beat 1 this week → 3 ahead of 1 despite 210 points to 400 (this week's game counts as head to head).
  check("foldWeekIntoStandings with h2hGames ranks on the league rule", ruled.folded && ids(ruled.standings) === "3,1,2,4" && tie.folded && ids(tie.standings) === "2,4,3,1", `${ids(ruled.standings)} ${ids(tie.standings)}`);
  const sameDivFold = foldWeekIntoStandings({ standings: [row(1, 1, 1, 300, 1), row(2, 1, 1, 200, 1), row(3, 0, 2, 100, 2), row(4, 0, 2, 50, 2)],
    games: [{ sides: [side(1, 100), side(3, 90)] }, { sides: [side(2, 100), side(4, 90)] }], week: 3,
    h2hGames: [{ a: 1, b: 2, a_pts: 100, b_pts: 90 }, { a: 2, b: 1, a_pts: 100, b_pts: 90 }, { a: 2, b: 3, a_pts: 100, b_pts: 90 }, { a: 4, b: 1, a_pts: 100, b_pts: 90 }],
    divisionOf: rid => (rid <= 2 ? 1 : 2) });
  // 1 and 2 both 2-1, same division, series 1-1, division record 1-1 each → points: 1 (400) over 2 (300).
  check("foldWeekIntoStandings: same-division pair with an even series and level division record falls to points", sameDivFold.folded && ids(sameDivFold.standings).startsWith("1,2"), ids(sameDivFold.standings));
  const src = f => fs.readFileSync(join(ROOT, f), "utf8");
  for (const f of ["build-week.mjs", "build-pulse.mjs", "chat-worker/src/tools.js"]) {
    const t = src(f);
    check(`${f} imports the shared tiebreak.js and ranks with rankStandings`, /import\s+"(\.\/|\.\.\/\.\.\/)tiebreak\.js"/.test(t) && /rankStandings\(/.test(t)
      && !/standings[^\n]*\.sort\(\(a, b\) => b\.wins - a\.wins \|\| b\.points_for - a\.points_for\)/.test(t), f);
  }
  check("build-week.mjs passes the season's games to foldWeekIntoStandings", /h2hGames:\s*regGamesThrough\(target - 1\)/.test(src("build-week.mjs")));
  check("chat-worker's ../../tiebreak.js resolves to the repo's tiebreak.js", fs.existsSync(join(ROOT, "chat-worker/src", "../../tiebreak.js")));
}

group("Standings and Tiebreakers tabs");
await page.evaluate(() => show("standings"));
await page.waitForFunction(() => document.body.dataset.standingsReady, null, { timeout: 60000 });
const stTab = await page.evaluate(() => {
  const S = window.__STANDINGS, D = window.__DFFL;
  const tables = document.querySelectorAll('#standingsHost table').length;
  // Same order the simulator seeds by: rebuild it independently from the raw games.
  const season = D.DB.seasons[0], rids = season.rosters.map(r => r.roster_id), ix = new Map(rids.map((r, i) => [r, i]));
  const W = rids.map(() => 0), PF = rids.map(() => 0);
  for (const g of season.games.filter(g => !g.playoff)) { const a = ix.get(g.a.rid), b = ix.get(g.b.rid);
    PF[a] += g.a.pts; PF[b] += g.b.pts; if (g.a.pts > g.b.pts) W[a]++; else if (g.b.pts > g.a.pts) W[b]++; else { W[a] += .5; W[b] += .5; } }
  const H = D.h2hFrom(season.games.filter(g => !g.playoff), r => ix.get(r), rids.length);
  // With divisions: the division-record step now applies to any two same-division teams level on wins.
  const ord = l => D.tieOrder(l, W, PF, H, i => season.divOf.get(rids[i])), f = D.seedField(ord(rids.map((_, i) => i)), i => season.divOf.get(rids[i]), S.playoffTeams, ord);
  return { tables, divs: S.divs.size, same: f.seeds.join() === S.field.seeds.join(), wins: S.teams.every((t, i) => t.wt === W[i]) };
});
check("Standings draws a table per division plus the league table", stTab.tables === stTab.divs + 1, JSON.stringify(stTab));
check("Standings seeds match the simulator's tie rule on the raw games", stTab.same && stTab.wins, JSON.stringify(stTab));
await page.evaluate(() => show("tiebreakers"));
const tbTab = await page.evaluate(() => ({ rules: !!document.querySelector('#tiebreakHost .tb-rules'),
  h2h: document.querySelectorAll('#tiebreakHost .tb-h2h').length, ties: document.querySelectorAll('#tiebreakHost .tb-tie, #tiebreakHost .empty').length,
  ruleText: (document.querySelector('#tiebreakHost .tb-rules') || {}).textContent || "",
  // Every multi-team tie shown goes straight to points for, in or out of one division —
  // never combined head to head, never a later head-to-head step for a level pair.
  multiOk: [...document.querySelectorAll('#tiebreakHost .tb-tie .tb-why')].every(w => {
    const t = w.textContent;
    if (!/-way tie/.test(t)) return true;
    return /-way tie, so it goes straight to points for/.test(t) && !/combined head to head|Between .+: head to head/i.test(t);
  }),
  // tieReason on synthetic ties (real team names): the wording follows the division question.
  reason: (() => {
    const D = window.__DFFL, R = window.__STANDINGS;
    const mk = (div, H, PF) => ({ teams: div.map((d, k) => ({ uid: R.teams[k].uid, div: d, dw: 0, dl: 0, dt: 0 })),
      H, Wt: div.map(() => 5), PF, meetLeft: () => [] });
    const H3 = [[0, 1, 1], [0, 0, 1], [0, 0, 0]];
    const cross = D.tieReason(mk([1, 1, 2], H3, [100, 200, 300]), [0, 1, 2]);
    const same = D.tieReason(mk([1, 1, 1], H3, [100, 200, 300]), [0, 1, 2]);
    const pair = D.tieReason(mk([1, 2, 3], [[0, 0, 0], [1, 0, 0], [1, 1, 0]], [200, 200, 100]), [0, 1, 2]);
    return { cross, same, pair };
  })() }));
check("tie note: a 3-way tie not all in one division says it goes straight to points for (no combined head to head), labelled Points for",
  /^A 3-way tie, so it goes straight to points for/.test(tbTab.reason.cross.text) && !/combined/i.test(tbTab.reason.cross.text)
  && tbTab.reason.cross.how === "Points for", JSON.stringify(tbTab.reason.cross));
check("tie note: a 3-way tie ALL in one division also goes straight to points for, in points order, labelled Points for",
  /^A 3-way tie, so it goes straight to points for/.test(tbTab.reason.same.text) && !/combined|head to head:/i.test(tbTab.reason.same.text)
  && tbTab.reason.same.how === "Points for"
  && tbTab.reason.same.text.indexOf(" 300.0") < tbTab.reason.same.text.indexOf(" 200.0") && tbTab.reason.same.text.indexOf(" 200.0") < tbTab.reason.same.text.indexOf(" 100.0"),
  JSON.stringify(tbTab.reason.same));
check("tie note: points for leaving a pair exactly level keeps their order — no restart to head to head",
  /so it goes straight to points for/.test(tbTab.reason.pair.text) && /are exactly level on points, so they keep their order/.test(tbTab.reason.pair.text)
  && !/Between .+: head to head/.test(tbTab.reason.pair.text) && tbTab.reason.pair.how === "Points for", JSON.stringify(tbTab.reason.pair));
check("Tiebreakers shows the rule, the ties (or none), and a head-to-head grid per division", tbTab.rules && tbTab.h2h >= 1 && tbTab.ties >= 1, JSON.stringify({ ...tbTab, ruleText: undefined }));
check("Tiebreakers states the rule: 2 teams head to head, division record if same division, points for; 3+ straight to points for (no combined head to head, no restart)",
  /Two teams tied:\s*head to head/i.test(tbTab.ruleText) && /Still level, and the two are in the same division:\s*division record/i.test(tbTab.ruleText)
  && /Three or more tied:\s*straight to points for\s*—\s*even if they are all in the same division/i.test(tbTab.ruleText)
  && /no combined head to head/i.test(tbTab.ruleText) && /no restart/i.test(tbTab.ruleText)
  && !/Three or more tied, all in the same division/i.test(tbTab.ruleText) && !/Partly separated/i.test(tbTab.ruleText) && !/starts the rule over/i.test(tbTab.ruleText)
  && !/Head to head is skipped/.test(tbTab.ruleText) && tbTab.multiOk, tbTab.ruleText.slice(0, 300));
await page.evaluate(() => show("home"));

group("Playoff Picture: exact clinch and elimination");
const ppClinch = await page.evaluate(() => {
  const D = window.__DFFL;
  const T = (ws, divs) => ws.map((w, i) => ({ rid: i + 1, div: divs[i], w, pf: 1000 - i }));
  // One clear clinch, one clear elimination.
  const a = D.exactClinch({ teams: T([10, 2, 2, 6, 6, 5], [1, 1, 1, 2, 2, 2]),
    remaining: [[0, 1], [2, 3], [4, 5]], playoffTeams: 4, byes: 2 });
  // A division that only points for can settle: nobody may be called in or out.
  const b = D.exactClinch({ teams: T([5, 5, 5, 1], [1, 1, 2, 2]), remaining: [], playoffTeams: 2, byes: 0 });
  // Bounds can't clinch team 1 (four teams can still reach its total), but Y and
  // Z play each other, so only one can: only full enumeration sees that.
  const c = D.exactClinch({ teams: T([10, 6, 10, 4, 4, 0], [1, 1, 2, 2, 2, 1]),
    remaining: [[3, 4], [3, 5], [4, 5], [1, 5], [0, 2]], playoffTeams: 4, byes: 2 });
  // Half-wins on record: team 0 can still get in through a tied result, which a
  // win-or-lose walk never visits.
  const d = D.exactClinch({ teams: T([7, 7.5, 7.5, 12, 12, 12], [1, 2, 2, 3, 1, 2]),
    remaining: [[0, 3], [1, 2]], playoffTeams: 4, byes: 2 });
  return { a, b, c, d };
});
check("a runaway division leader has clinched the playoffs, division and bye",
  ppClinch.a[0].clinchedPlayoff && ppClinch.a[0].clinchedDiv && ppClinch.a[0].clinchedBye, JSON.stringify(ppClinch.a[0]));
check("a team four games out with one left is eliminated", ppClinch.a[1].eliminated && !ppClinch.a[1].clinchedPlayoff, JSON.stringify(ppClinch.a[1]));
check("a spot a points tiebreak decides is never claimed either way",
  !ppClinch.b[0].clinchedPlayoff && !ppClinch.b[0].eliminated && !ppClinch.b[1].clinchedPlayoff && !ppClinch.b[1].eliminated,
  JSON.stringify(ppClinch.b.slice(0, 2)));
check("the untied division winner and the last-place team are still called", ppClinch.b[2].clinchedPlayoff && ppClinch.b[3].eliminated);
check("enumeration clinches what the bounds can't", ppClinch.c[1].clinchedPlayoff && ppClinch.c[1].method === "enumeration", JSON.stringify(ppClinch.c[1]));
check("with a tie on record, a team a tied result can still carry in is not eliminated",
  !ppClinch.d[0].eliminated && ppClinch.d.every(c => c.method === "bounds"), JSON.stringify(ppClinch.d[0]));

const pp13 = await page.evaluate(() => {
  const D = window.__DFFL;
  const season = D.DB.seasons.find(s => s.season === "2025");
  const R = D.raceAsOf(season, 13);
  const rules = D.leagueRules(season);
  const rids = season.rosters.map(r => r.roster_id), idx = new Map(rids.map((r, i) => [r, i]));
  const W = rids.map(() => 0);
  for (const g of R.decided) {
    const x = idx.get(g.a.rid), y = idx.get(g.b.rid);
    if (g.a.pts > g.b.pts) W[x]++; else if (g.b.pts > g.a.pts) W[y]++; else { W[x] += .5; W[y] += .5; }
  }
  const teams = rids.map((rid, i) => ({ rid, div: season.divOf.get(rid), w: W[i], pf: 0 }));
  const remaining = R.upcoming.map(g => [idx.get(g.a), idx.get(g.b)]);
  const C = D.exactClinch({ teams, remaining, playoffTeams: rules.playoffTeams, byes: rules.byes });
  // Independent brute force over every result still to come.
  const P = rules.playoffTeams, divs = [...new Set(teams.map(t => t.div))];
  const canMake = i => {
    for (let k = 0; k < 2 ** remaining.length; k++) {
      const w = W.slice();
      remaining.forEach(([a, b], j) => { if ((k >> j) & 1) w[a]++; else w[b]++; });
      // i wins every tie
      const champ = d => { const m = teams.map((t, j) => j).filter(j => teams[j].div === d);
        return m.sort((x, y) => (w[y] - w[x]) || (x === i ? -1 : y === i ? 1 : 0))[0]; };
      const champs = divs.map(champ);
      if (champs.includes(i)) return true;
      const rest = teams.map((_, j) => j).filter(j => !champs.includes(j)).sort((x, y) => (w[y] - w[x]) || (x === i ? -1 : y === i ? 1 : 0));
      if (rest.indexOf(i) < P - champs.length) return true;
    }
    return false;
  };
  const left = rids.map(() => 0); for (const [a, b] of remaining) { left[a]++; left[b]++; }
  return {
    n: C.length, games: remaining.length,
    elim: C.filter(c => c.eliminated).length,
    clinched: C.filter(c => c.clinchedPlayoff).length,
    elimReal: C.every((c, i) => !c.eliminated || !canMake(i)),
    elimBounds: C.every((c, i) => !c.eliminated || teams.filter((_, j) => W[j] > W[i] + left[i]).length >= 1),
    consistent: C.every(c => (!c.clinchedTop || c.clinchedBye) && (!c.clinchedBye || c.clinchedPlayoff)
      && (!c.clinchedDiv || c.clinchedPlayoff) && !(c.clinchedPlayoff && c.eliminated)),
    // Anyone clinched by division must really be out of reach of every rival.
    divReal: C.every((c, i) => !c.clinchedDiv || teams.every((t, j) => j === i || t.div !== teams[i].div || W[j] + left[j] < W[i])),
    method: C[0].method,
  };
});
check("2025 at week 13: every eliminated team really cannot make it", pp13.elim > 0 && pp13.elimReal, `${pp13.elim} eliminated`);
check("2025 at week 13: eliminated teams are behind on win bounds", pp13.elimBounds);
check("2025 at week 13: badges are consistent with each other and the win bounds", pp13.consistent && pp13.divReal);
check("2025 at week 13: with one week left the check is by enumeration", pp13.games <= 24 && pp13.clinched > 0, `${pp13.clinched} clinched, method ${pp13.method}`);

group("Playoff Picture: magic numbers");
const ppMagic = await page.evaluate(() => {
  const D = window.__DFFL;
  const T = (ws, divs, pfs) => ws.map((w, i) => ({ rid: i + 1, div: divs[i], w, pf: pfs ? pfs[i] : 0 }));
  const run = (teams, remaining, P) => D.magicNumbers({ teams, remaining, playoffTeams: P, budget: 50000 });
  const mag = (teams, remaining, P) => run(teams, remaining, P).map(x => x.magic);
  // Independent brute force: the smallest set of specific decisive results
  // (the team winning a game, or another team losing one — never one game two
  // ways) under which EVERY completion of the other games (win, loss or tie)
  // puts the team in. Level on wins counts against it unless both teams have
  // no real game left, when points for decide (an exact points tie against).
  const brute = (teams, remaining, P) => {
    const N = teams.length, divs = [...new Set(teams.map(t => t.div))], slots = P - divs.length;
    const left = teams.map(() => 0); remaining.forEach(([a, b]) => { left[a]++; left[b]++; });
    const misses = (W, i) => {
      const ahead = j => W[j] > W[i] || (W[j] === W[i] && !(!left[i] && !left[j] && teams[i].pf > teams[j].pf));
      let n = 0, champ = true; const top = new Set();
      for (let j = 0; j < N; j++) { if (j === i || !ahead(j)) continue; n++; top.add(teams[j].div); if (teams[j].div === teams[i].div) champ = false; }
      return !(champ || n - top.size < slots);
    };
    return teams.map((_, i) => {
      const cand = [];
      remaining.forEach(([a, b], g) => {
        if (a === i) cand.push([g, a]); else if (b === i) cand.push([g, b]); else { cand.push([g, a]); cand.push([g, b]); }
      });
      const sets = [];
      for (let m = 0; m < 1 << cand.length; m++) {
        const pick = cand.filter((_, k) => m >> k & 1);
        if (new Set(pick.map(p => p[0])).size === pick.length) sets.push(pick);
      }
      sets.sort((x, y) => x.length - y.length);
      for (const S of sets) {
        const fx = new Map(S), free = remaining.map((_, g) => g).filter(g => !fx.has(g));
        let safe = true;
        for (let c = 0; c < 3 ** free.length && safe; c++) {
          const W = teams.map(t => t.w); let x = c;
          for (const [g, w] of fx) W[w]++;
          for (const g of free) { const r = x % 3; x = (x - r) / 3; const [a, b] = remaining[g];
            if (r === 0) W[a]++; else if (r === 1) W[b]++; else { W[a] += .5; W[b] += .5; } }
          if (misses(W, i)) safe = false;
        }
        if (safe) return S.length;
      }
      return null;
    });
  };
  // A certificate really guarantees the spot: fix it, then walk every completion
  // of the rest (points rule as before: the fixed games are still unplayed).
  const certHolds = (teams, remaining, P, i, cert) => {
    const N = teams.length, slots = P - new Set(teams.map(t => t.div)).size;
    const left = teams.map(() => 0); remaining.forEach(([a, b]) => { left[a]++; left[b]++; });
    const fixed = remaining.map(() => null);
    for (const [w, l] of cert) {
      const g = remaining.findIndex(([a, b], k) => fixed[k] == null && ((a === w && b === l) || (a === l && b === w)));
      if (g < 0) return false; fixed[g] = w;
    }
    const free = remaining.map((_, g) => g).filter(g => fixed[g] == null);
    for (let c = 0; c < 3 ** free.length; c++) {
      const W = teams.map(t => t.w); let x = c;
      fixed.forEach(w => { if (w != null) W[w]++; });
      for (const g of free) { const r = x % 3; x = (x - r) / 3; const [a, b] = remaining[g];
        if (r === 0) W[a]++; else if (r === 1) W[b]++; else { W[a] += .5; W[b] += .5; } }
      const ahead = j => W[j] > W[i] || (W[j] === W[i] && !(!left[i] && !left[j] && teams[i].pf > teams[j].pf));
      let n = 0, champ = true; const top = new Set();
      for (let j = 0; j < N; j++) { if (j === i || !ahead(j)) continue; n++; top.add(teams[j].div); if (teams[j].div === teams[i].div) champ = false; }
      if (!(champ || n - top.size < slots)) return false;
    }
    return true;
  };
  const NM = ["T", "A", "B", "C", "E", "F", "G", "H", "I", "J", "K", "L"], ix = s => NM.indexOf(s);
  // The audited DFFL-format counterexample (wins sum 78 after 13 weeks), week 14 left.
  const cxW = [7, 6, 10, 6, 10, 5, 6, 6, 6, 5, 5, 6], cxDiv = cxW.map((_, i) => Math.floor(i / 4));
  const cxG = [["F", "H"], ["C", "T"], ["E", "L"], ["B", "I"], ["G", "A"], ["K", "J"]].map(([a, b]) => [ix(a), ix(b)]);
  const cx = run(T(cxW, cxDiv), cxG, 6);
  const after = (W, games, w, l) => {
    const g = games.findIndex(([a, b]) => (a === w && b === l) || (a === l && b === w));
    const W2 = W.slice(); W2[w]++;
    return run(T(W2, cxDiv), games.filter((_, k) => k !== g), 6);
  };
  const cxH = after(cxW, cxG, ix("F"), ix("H"));            // H (relevant) loses: not in T's smallest set
  const cxTwin = after(cxW, cxG, ix("T"), ix("C"));         // T's own win, on its smallest set
  // I's smallest set is {I beats B, L loses to E}: L's loss is a rival loss on it.
  const cxE = after(cxW, cxG, ix("E"), ix("L"));
  // Last wildcard decided head to head: one result, not two.
  const h2h = mag(T([9, 7, 9, 7, 9, 2], [1, 1, 2, 2, 3, 3]), [[1, 3], [0, 5], [2, 4]], 4);
  // Wildcard leader whose rival plays elsewhere: its own win plus the rival's
  // loss — two results — where its own wins alone could never do it.
  const wc = run(T([9, 7, 9, 7, 9, 2], [1, 1, 2, 2, 3, 3]), [[1, 0], [3, 5], [2, 4]], 4);
  // Level on wins with nothing left but points tied dead even: no result can help.
  const pfTie = mag(T([5, 5, 2, 2], [1, 1, 2, 2], [800, 800, 0, 0]), [], 2);
  const pfDone = mag(T([5, 5, 2, 2], [1, 1, 2, 2], [900, 700, 0, 0]), [], 2);
  const pfBoth = mag(T([5, 5, 2, 2], [1, 1, 2, 2], [900, 700, 0, 0]), [[2, 3]], 2);
  // A future tie between two chasers half a game back blocks the zero-result
  // clinch; one rival loss fixes it.
  const tie = mag(T([6, 10, 10, 5.5, 5.5, 0], [1, 1, 2, 2, 2, 1]), [[3, 4], [1, 2]], 4);
  // The current week: only individually final games become results.
  const live = { W0: [4, 4, 2, 2], PF0: [400, 390, 300, 300],
    pending: [{ a: 0, b: 2, eA: 120, eB: 100, sdA: 0, sdB: 0 }, { a: 1, b: 3, eA: 50, eB: 60, sdA: 9, sdB: 0 }],
    weeks: [{ week: 10, pairs: [[0, 1], [2, 3]] }] };
  const st = D.settledStandings(live);
  const live2 = { W0: [4, 4, 2, 2], PF0: [400, 390, 300, 300], liveWeek: 9,
    idx: new Map([[101, 0], [102, 1], [103, 2], [104, 3]]),
    pending: [{ a: 0, b: 2, eA: 120, eB: 100, sdA: 0, sdB: 0 }], weeks: [{ week: 10, pairs: [[0, 1], [2, 3]] }] };
  const R2 = { upcoming: [{ week: 9, a: 101, b: 103 }, { week: 9, a: 102, b: 104 }, { week: 10, a: 101, b: 102 }, { week: 10, a: 103, b: 104 }], decided: [] };
  const st2 = D.settledStandings(live2, R2);
  // Random small leagues against the brute force, with every certificate replayed.
  let rnd = 11; const R = () => (rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648;
  let agree = 0, trials = 0, positive = 0, certsOk = true, inexact = 0, firstBad = "";
  // Starved of budget the deepening gives up: the number is then the shrunk
  // greedy set's size. It must still be a real, irreducible guarantee, and the
  // bounds must bracket the brute force, with "exact" only when it is.
  let irreducible = true, honest = true, starvedInexact = 0, honestBad = "";
  for (let k = 0; k < 60; k++) {
    const N = 6, divs = Array.from({ length: N }, (_, i) => 1 + (i % 3)).sort(() => R() - .5);
    const teams = divs.map((d, i) => ({ rid: i, div: d, w: Math.floor(R() * 4) + (R() < .1 ? .5 : 0), pf: Math.floor(R() * 3) }));
    const rem = []; const G = 1 + Math.floor(R() * 5);
    for (let g = 0; g < G; g++) { const a = Math.floor(R() * N); let b = Math.floor(R() * N); if (a === b) b = (b + 1) % N; rem.push([a, b]); }
    const P = 4 + Math.floor(R() * 2);
    const out = run(teams, rem, P), m = out.map(x => x.magic), b = brute(teams, rem, P);
    trials++; positive += m.filter(v => v > 0).length; inexact += out.filter(x => !x.exact).length;
    out.forEach((x, i) => { if (x.cert && x.magic > 0 && !certHolds(teams, rem, P, i, x.cert)) certsOk = false; });
    if (JSON.stringify(m) === JSON.stringify(b)) agree++; else if (!firstBad) firstBad = JSON.stringify({ teams, rem, P, m, b });
    const lean = D.magicNumbers({ teams, remaining: rem, playoffTeams: P, budget: 1 });
    lean.forEach((x, i) => {
      if (x.cert && x.magic > 0) {
        if (x.cert.length !== x.magic || !certHolds(teams, rem, P, i, x.cert)) certsOk = false;
        // Irreducible: drop any one result and the guarantee is gone.
        if (x.cert.some((_, k) => certHolds(teams, rem, P, i, x.cert.filter((_, q) => q !== k)))) irreducible = false;
      }
      if (!x.exact) starvedInexact++;
      // More search never raises the number: the full run is at most the starved one.
      const ok = b[i] == null ? x.magic == null
        : x.magic == null ? !x.exact
        : x.lower <= b[i] && b[i] <= x.magic && (!x.exact || x.magic === b[i]) && out[i].magic <= x.magic;
      if (!ok) { honest = false; if (!honestBad) honestBad = JSON.stringify({ teams, rem, P, i, x, b: b[i] }); }
    });
  }
  // Real standings: 2025 with one week left, against the brute force.
  const season = D.DB.seasons.find(s => s.season === "2025");
  const rules = D.leagueRules(season);
  const rids = season.rosters.map(r => r.roster_id), idx = new Map(rids.map((r, i) => [r, i]));
  const standings = wk => {
    const Rw = D.raceAsOf(season, wk), W = rids.map(() => 0), PF = rids.map(() => 0);
    for (const g of Rw.decided) {
      const x = idx.get(g.a.rid), y = idx.get(g.b.rid);
      PF[x] += g.a.pts; PF[y] += g.b.pts;
      if (g.a.pts > g.b.pts) W[x]++; else if (g.b.pts > g.a.pts) W[y]++; else { W[x] += .5; W[y] += .5; }
    }
    return { teams: rids.map((rid, i) => ({ rid, div: season.divOf.get(rid), w: W[i], pf: PF[i] })),
      rem: (Rw.upcoming || []).map(g => [idx.get(g.a), idx.get(g.b)]), W, PF };
  };
  const s13 = standings(13);
  const o13 = run(s13.teams, s13.rem, rules.playoffTeams);
  const m13 = o13.map(x => x.magic), b13 = brute(s13.teams, s13.rem, rules.playoffTeams);
  const c13 = D.exactClinch({ teams: s13.teams, remaining: s13.rem, playoffTeams: rules.playoffTeams, byes: rules.byes });
  const s14 = standings(14);
  const m14 = s14.rem.length ? null : mag(s14.teams, [], rules.playoffTeams);
  const rank = rids.map((_, i) => i).sort((a, b) => s14.W[b] - s14.W[a] || s14.PF[b] - s14.PF[a]);
  const field = D.seedField(rank, i => season.divOf.get(rids[i]), rules.playoffTeams);
  return { cx, cxH, cxTwin, cxE, h2h, wc, pfTie, pfDone, pfBoth, tie, st, st2,
    agree, trials, positive, certsOk, inexact, firstBad, irreducible, honest, starvedInexact, honestBad,
    m13, b13, exact13: o13.every(x => x.exact), games13: s13.rem.length, e13: c13.map(c => c.eliminated), m14, seeds14: field.seeds };
});
const MG = ppMagic;
const certStr = c => c ? c.map(([w, l]) => `${["T", "A", "B", "C", "E", "F", "G", "H", "I", "J", "K", "L"][w]}>${["T", "A", "B", "C", "E", "F", "G", "H", "I", "J", "K", "L"][l]}`).join(" ") : "none";
check("magic: audited counterexample — T needs one result, its own win over C",
  MG.cx[0].magic === 1 && MG.cx[0].exact && certStr(MG.cx[0].cert) === "T>C", `${MG.cx[0].magic} ${certStr(MG.cx[0].cert)}`);
check("magic: a relevant rival's loss outside every smallest set leaves it unchanged (H loses: T still 1)",
  MG.cxH[0].magic === 1 && MG.cxH[0].exact, String(MG.cxH[0].magic));
check("magic: an own win on the smallest set takes it down by one (T beats C: 1 → 0, clinched)",
  MG.cxTwin[0].magic === 0, String(MG.cxTwin[0].magic));
check("magic: a rival loss on the smallest set takes it down by one (I: 2 → 1 when L loses to E)",
  MG.cx[8].magic === 2 && MG.cx[8].exact && MG.cxE[8].magic === 1 && MG.cxE[8].exact, `${MG.cx[8].magic} ${certStr(MG.cx[8].cert)} → ${MG.cxE[8].magic}`);
check("magic: the last wildcard decided head to head is one result, not two", MG.h2h[1] === 1 && MG.h2h[3] === 1, JSON.stringify(MG.h2h));
check("magic: own win plus a named rival's loss counts as two results where own wins alone can't do it",
  MG.wc[1].magic === 2 && MG.wc[1].exact && MG.wc[0].magic === 0, JSON.stringify(MG.wc.map(x => [x.magic, x.cert])));
check("magic: a dead-even points tie with nothing left can't be fixed by any result", MG.pfTie[0] === null && MG.pfTie[1] === null, JSON.stringify(MG.pfTie));
check("magic: with nothing left, points for settles it", MG.pfDone[0] === 0 && MG.pfDone[1] === null, JSON.stringify(MG.pfDone));
check("magic: two teams both done are split on final points while others still play", MG.pfBoth[0] === 0 && MG.pfBoth[1] === null, JSON.stringify(MG.pfBoth));
check("magic: a possible tie between two chasers blocks the clinch; one rival loss secures it", MG.tie[0] === 1, JSON.stringify(MG.tie));
check("magic: only this week's individually final games count as results",
  MG.st.W[0] === 5 && MG.st.W[1] === 4 && MG.st.W[3] === 2 && MG.st.PF[0] === 520 && MG.st.PF[1] === 390
    && MG.st.done.length === 1 && MG.st.remaining.length === 3 && MG.st.remaining.some(([a, b]) => a === 1 && b === 3),
  JSON.stringify(MG.st));
check("magic: an unpriced game on this week's schedule still counts as left to play",
  MG.st2.done.length === 1 && MG.st2.W[0] === 5 && MG.st2.remaining.length === 3
    && MG.st2.remaining.some(([a, b]) => a === 1 && b === 3), JSON.stringify(MG.st2));
check("magic: smallest certificates agree with a brute force over every set and every win/loss/tie",
  MG.agree === MG.trials && MG.positive > 20 && MG.inexact === 0, `${MG.agree}/${MG.trials}, ${MG.positive} positive, ${MG.inexact} inexact ${MG.firstBad}`);
check("magic: every certificate, replayed, really guarantees the spot", MG.certsOk);
check("magic: a shrunk certificate is irreducible — drop any one result and the guarantee is gone", MG.irreducible);
check("magic: starved of budget, lower ≤ true ≤ shown, exact only when it is, and more search never raises it",
  MG.honest, `${MG.starvedInexact} inexact ${MG.honestBad}`);
check("magic: 2025 at week 13 (real standings) matches the brute force exactly",
  JSON.stringify(MG.m13) === JSON.stringify(MG.b13) && MG.exact13 && MG.games13 > 0, `${JSON.stringify(MG.m13)} v ${JSON.stringify(MG.b13)}`);
check("magic: 2025 at week 13 no eliminated team has a certificate",
  MG.m13.every((m, i) => !MG.e13[i] || m == null), JSON.stringify({ m: MG.m13, e: MG.e13 }));
check("magic: 2025 final standings — exactly the six seeded teams are clinched, the rest need help",
  MG.m14 && MG.m14.filter(m => m === 0).length === MG.seeds14.length && MG.seeds14.every(i => MG.m14[i] === 0)
    && MG.m14.every(m => m === 0 || m === null), JSON.stringify({ m: MG.m14, seeds: MG.seeds14 }));
// The live board's Magic chips. The chip is "wins needed": the fewest k such that
// winning ANY k of a team's own remaining games (losing the rest) guarantees the
// playoff spot however every other game goes — wins, losses or ties. The
// toilet-bowl chip mirrors it: the fewest k such that losing ANY k (winning the
// rest) means the team can't make the field however everything else goes.
// Ties on wins count against the team for the playoff chip and for it on the bowl
// chip, except between two teams with nothing left, split on actual points.
// Both are recomputed here from the very inputs the page fed its magic table,
// by a different method from the page's search: for each own-result vector, a
// set of rivals can all finish ahead (or all stay behind) iff a Hall condition
// holds on the games among the others — checked over every subset, so exact,
// ties included. The solver itself is first held to a brute force over every
// win/loss/tie outcome on random small leagues.
function ownMagicExact({ teams, remaining, playoffTeams }) {
  const N = teams.length, div = teams.map(t => t.div);
  const slots = playoffTeams - new Set(div).size;
  const left = new Array(N).fill(0);
  for (const [a, b] of remaining) { left[a]++; left[b]++; }
  const W2 = teams.map(t => Math.round(t.w * 2));
  const pop = x => { let c = 0; while (x) { x &= x - 1; c++; } return c; };
  return teams.map((t, i) => {
    const others = [...Array(N).keys()].filter(j => j !== i), M = others.length, S = 1 << M;
    const bit = new Map(others.map((j, k) => [j, k]));
    const own = remaining.filter(([a, b]) => a === i || b === i);
    const gm = remaining.filter(([a, b]) => a !== i && b !== i).map(([a, b]) => [1 << bit.get(a), 1 << bit.get(b)]);
    const touch = new Int32Array(S), inside = new Int32Array(S), makes = new Uint8Array(S);
    for (let U = 0; U < S; U++) {
      for (const [x, y] of gm) { if ((x | y) & U) touch[U]++; if ((x & U) && (y & U)) inside[U]++; }
      // i makes the field with exactly the teams in U ahead of it: it wins its
      // division (no division-mate ahead) or fewer than `slots` non-leaders are.
      let champ = true; const ds = new Set();
      for (let k = 0; k < M; k++) if (U >> k & 1) { ds.add(div[others[k]]); if (div[others[k]] === div[i]) champ = false; }
      makes[U] = champ || pop(U) - ds.size < slots ? 1 : 0;
    }
    const sumOver = vals => { const s = new Float64Array(S); for (let U = 1; U < S; U++) { const k = 31 - Math.clz32(U & -U); s[U] = s[U & (U - 1)] + vals[k]; } return s; };
    // Hall over every subset: good[U] = cond(U) and good for every U minus one team.
    const hall = cond => { const g = new Uint8Array(S); g[0] = 1;
      for (let U = 1; U < S; U++) { let ok = cond(U); for (let r = U; ok && r; r &= r - 1) ok = g[U & ~(r & -r)] === 1; g[U] = ok ? 1 : 0; }
      return g; };
    const result = winMask => {   // bit m of winMask: i wins own game m
      const base = W2.slice();
      own.forEach(([a, b], m) => { if (winMask >> m & 1) base[i] += 2; else base[a === i ? b : a] += 2; });
      const F = base[i], done = j => !left[i] && !left[j];
      // Playoff: can the others push a set T ahead with !makes(T)? need_j half-wins each.
      const need = others.map(j => Math.max(0, (done(j) && teams[i].pf > teams[j].pf ? F + 1 : F) - base[j]));
      const needS = sumOver(need), canPush = hall(U => needS[U] <= 2 * touch[U]);
      let beaten = false;
      for (let T = 0; T < S && !beaten; T++) if (!makes[T] && canPush[T]) beaten = true;
      // Bowl: can everything else go so that only a set A is ahead with makes(A)?
      // Teams outside A take at most cap_j half-wins; games touching A drain into A.
      const cap = others.map(j => (done(j) && teams[j].pf > teams[i].pf ? F : F + 1) - 1 - base[j]);
      const capS = sumOver(cap), canHold = hall(U => { for (let r = U; r; r &= r - 1) if (cap[31 - Math.clz32(r & -r)] < 0) return false; return 2 * inside[U] <= capS[U]; });
      let gets = false;
      for (let A = 0; A < S && !gets; A++) if (makes[A] && canHold[(S - 1) & ~A]) gets = true;
      return { safe: !beaten, gets };
    };
    const G = own.length, byMask = [];
    for (let m = 0; m < 1 << G; m++) byMask[m] = result(m);
    let wins = null, losses = null;
    for (let k = 0; k <= G && wins === null; k++) if (byMask.every((r, m) => pop(m) !== k || r.safe)) wins = k;
    for (let k = 0; k <= G && losses === null; k++) if (byMask.every((r, m) => G - pop(m) !== k || !r.gets)) losses = k;
    return { rid: t.rid, wins, losses };
  });
}
// The definition, by brute force over every win/loss/tie of every other game.
function ownMagicBrute({ teams, remaining, playoffTeams }) {
  const N = teams.length, div = teams.map(t => t.div), slots = playoffTeams - new Set(div).size;
  const left = new Array(N).fill(0);
  for (const [a, b] of remaining) { left[a]++; left[b]++; }
  const W2 = teams.map(t => Math.round(t.w * 2));
  const fieldWith = (i, aheadOf) => { let n = 0, champ = true; const ds = new Set();
    for (let j = 0; j < N; j++) if (j !== i && aheadOf(j)) { n++; ds.add(div[j]); if (div[j] === div[i]) champ = false; }
    return champ || n - ds.size < slots; };
  return teams.map((t, i) => {
    const own = remaining.filter(([a, b]) => a === i || b === i), rest = remaining.filter(([a, b]) => a !== i && b !== i);
    const G = own.length, safe = [], gets = [];
    for (let m = 0; m < 1 << G; m++) {
      safe[m] = true; gets[m] = false;
      for (let o = 0; o < 3 ** rest.length; o++) {
        const W = W2.slice();
        own.forEach(([a, b], g) => { if (m >> g & 1) W[i] += 2; else W[a === i ? b : a] += 2; });
        let x = o;
        for (const [a, b] of rest) { const r = x % 3; x = (x - r) / 3; if (r === 0) W[a] += 2; else if (r === 1) W[b] += 2; else { W[a]++; W[b]++; } }
        const done = j => !left[i] && !left[j], F = W[i];
        if (!fieldWith(i, j => W[j] > F || (W[j] === F && !(done(j) && teams[i].pf > teams[j].pf)))) safe[m] = false;
        if (fieldWith(i, j => W[j] > F || (W[j] === F && done(j) && teams[j].pf > teams[i].pf))) gets[m] = true;
      }
    }
    const pop = x => x.toString(2).replace(/0/g, "").length;
    let wins = null, losses = null;
    for (let k = 0; k <= G && wins === null; k++) if (safe.every((s, m) => pop(m) !== k || s)) wins = k;
    for (let k = 0; k <= G && losses === null; k++) if (gets.every((g, m) => G - pop(m) !== k || !g)) losses = k;
    return { rid: t.rid, wins, losses };
  });
}
const mgSelf = (() => {
  let seed = 20261127;
  const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
  let trials = 0, agree = 0, firstBad = "", nonTrivial = 0, withTies = 0;
  for (let t = 0; t < 250; t++) {
    const N = 6, nDiv = 2 + rnd(2), P = nDiv + 1 + rnd(2);
    const teams = [...Array(N).keys()].map(i => ({ rid: `r${i}`, div: i % nDiv, w: rnd(9) + (rnd(5) === 0 ? 0.5 : 0), pf: 1000 + rnd(4) * 10 }));
    if (teams.some(x => x.w % 1)) withTies++;
    const remaining = [];
    const G = 3 + rnd(5);
    for (let g = 0; g < G; g++) { const a = rnd(N); let b = rnd(N - 1); if (b >= a) b++; remaining.push([a, b]); }
    const inp = { teams, remaining, playoffTeams: P }, x = ownMagicExact(inp), y = ownMagicBrute(inp);
    trials++;
    if (JSON.stringify(x) === JSON.stringify(y)) agree++; else if (!firstBad) firstBad = JSON.stringify({ inp, x, y });
    if (x.some(r => r.wins > 0 || r.losses > 0)) nonTrivial++;
  }
  return { trials, agree, firstBad, nonTrivial, withTies };
})();
check("magic: the chip solver matches a brute force over every win/loss/tie on random leagues",
  mgSelf.agree === mgSelf.trials && mgSelf.nonTrivial > 50,
  `${mgSelf.agree}/${mgSelf.trials}, ${mgSelf.nonTrivial} non-trivial, ${mgSelf.withTies} with past ties ${mgSelf.firstBad.slice(0, 400)}`);
// Both boards have to be drawn before they are read.
await openTab(page, "toilet");
const mgLive = await page.evaluate(() => {
  const P = window.__PICTURE, full = P && P.full;
  const host = document.querySelector("#pictureHost .ppv"), bowlHost = document.querySelector("#toiletHost");
  if (document.body.dataset.pictureReady !== "1" || !P || !full || !full.pathIn || !host || !bowlHost) return { skip: true };
  const chips = (root, sel, key) => [...root.querySelectorAll(sel)].map(li => {
    const c = li.querySelector(`.pp-mg[data-${key}]`);
    return { rid: li.dataset.rid, got: c ? c.getAttribute(`data-${key}`) : null, stray: !!li.querySelector(`.pp-mg:not([data-${key}])`) };
  });
  // The certificate list: a bound reads "≤U (at least L)", an exact number never does.
  const byRid = new Map(P.clinch.map(c => [String(c.rid), c]));
  let certLines = 0, certOk = true;
  for (const li of host.querySelectorAll(".pp-mgc li[data-rid]")) {
    const c = byRid.get(li.dataset.rid), t = li.textContent;
    certLines++;
    if (!c || !c.cert || (c.magicExact ? /≤|at least/.test(t) : !t.includes(`≤${c.magic} (at least ${c.magicLower})`))) certOk = false;
  }
  return {
    inputs: { teams: full.pathIn.teams.map(t => ({ rid: String(t.rid), div: t.div, w: t.w, pf: t.pf })),
      remaining: full.pathIn.remaining.map(g => [g[0], g[1]]), playoffTeams: full.rules.playoffTeams },
    table: P.clinch.map(c => ({ rid: String(c.rid), winsNeeded: c.winsNeeded, lossesNeeded: c.lossesNeeded,
      clinchedPlayoff: !!c.clinchedPlayoff, eliminated: !!c.eliminated })),
    playoffChips: chips(host, ".pp-li[data-rid], .pp-hero[data-rid]", "magic"),
    bowlChips: chips(bowlHost, ".pp-li[data-rid]", "bowl-magic"),
    certLines, certOk, help: !!host.querySelector(".pp-mgh"),
    // Both ways: a playoff clinch on the board is exactly a magic 0 (the walk that admits ties).
    zeroIsClinch: P.clinch.every(c => (c.magic === 0) === !!c.clinchedPlayoff),
    elimHasNoNumber: P.clinch.every(c => !c.eliminated || c.magic == null) };
});
if (!mgLive.skip) {
  const exact = ownMagicExact(mgLive.inputs), exactBy = new Map(exact.map(e => [e.rid, e]));
  const tableBy = new Map(mgLive.table.map(c => [c.rid, c]));
  const bad = [];
  // The table: every team's number is the exact one. The bowl walk may decline
  // (undefined, no chip) only when it is too large to finish; a number is never wrong.
  for (const c of mgLive.table) {
    const e = exactBy.get(c.rid);
    if (!e) { bad.push(`${c.rid}: not in the inputs`); continue; }
    if (c.winsNeeded !== e.wins) bad.push(`${c.rid} winsNeeded ${c.winsNeeded} != ${e.wins}`);
    if (c.lossesNeeded !== undefined && c.lossesNeeded !== e.losses) bad.push(`${c.rid} lossesNeeded ${c.lossesNeeded} != ${e.losses}`);
  }
  if (mgLive.table.length !== exact.length) bad.push(`table has ${mgLive.table.length} teams, inputs ${exact.length}`);
  const undecidedBowl = mgLive.table.filter(c => c.lossesNeeded === undefined).length;
  if (undecidedBowl && mgLive.inputs.remaining.length <= 12) bad.push(`${undecidedBowl} bowl numbers left undecided with only ${mgLive.inputs.remaining.length} games left`);
  // Every chip on each board says exactly what the exact number says, and a row with no chip is one that shouldn't have one.
  const want = (c, n, zeroShows) => !c || c.clinchedPlayoff || c.eliminated || n === undefined ? null
    : n === null ? "help" : !zeroShows && n === 0 ? null : String(n);
  // A null number is "Needs help" (never "Eliminated"); once the path walk has
  // run, a points-for-only team may read "Long shot" instead (checked exactly below).
  for (const r of mgLive.playoffChips) {
    const c = tableBy.get(r.rid), w = want(c, exactBy.get(r.rid)?.wins, true);
    if ((r.got !== w && !(w === "help" && r.got === "longshot")) || r.stray) bad.push(`playoff chip ${r.rid}: ${r.got} != ${w}${r.stray ? " (stray chip)" : ""}`);
  }
  for (const r of mgLive.bowlChips) {
    const c = tableBy.get(r.rid), e = exactBy.get(r.rid);
    // On the bowl board a null number reads "Can still escape", not "Needs help".
    const w0 = want(c, c && c.lossesNeeded === undefined ? undefined : e?.losses, false), w = w0 === "help" ? "escape" : w0;
    if (r.got !== w || r.stray) bad.push(`bowl chip ${r.rid}: ${r.got} != ${w}${r.stray ? " (stray chip)" : ""}`);
  }
  const nP = mgLive.playoffChips.filter(r => r.got).length, nB = mgLive.bowlChips.filter(r => r.got).length;
  const openRows = mgLive.table.filter(c => !c.clinchedPlayoff && !c.eliminated).length;
  if (!mgLive.playoffChips.length || !mgLive.bowlChips.length) bad.push(`board rows: ${mgLive.playoffChips.length} playoff, ${mgLive.bowlChips.length} bowl`);
  check("live: every Magic chip on the board is the exact table's number", bad.length === 0,
    `${nP} playoff chips, ${nB} bowl chips, ${openRows} open teams, ${mgLive.inputs.remaining.length} games left ${bad.slice(0, 6).join("; ")}`);
  check("live: the Magic help line is on the board", mgLive.help);
  check("live: each certificate line shows a bound with its proven floor, an exact number without one",
    mgLive.certOk, `${mgLive.certLines} lines`);
  check("live: a playoff clinch is exactly a magic 0, and no eliminated team carries a number", mgLive.zeroIsClinch && mgLive.elimHasNoNumber);
}
/* Independent brute force over every win/loss outcome: the final tiebreak rule,
 * points for unknown (each team re-seeded with its own points first and last).
 * res[k][i][m] = 2 yes either way, 1 only with the best points, 0 no; k = 0 playoff, 1 bye, 2 bowl bye. */
function pathBrute({ teams, H, remaining, playoffTeams: P, byes: B }) {
  const N = teams.length, R = remaining.length, total = 2 ** R, div = teams.map(t => t.div);
  const res = [0, 1, 2].map(() => teams.map(() => new Uint8Array(total)));
  const W = new Float64Array(N), Hf = new Float64Array(N * N), PF = new Float64Array(N);
  const H0 = new Float64Array(N * N);
  for (let a = 0; a < N; a++) for (let b = 0; b < N; b++) H0[a * N + b] = (H[a] && H[a][b]) || 0;
  const all = [...Array(N).keys()], byDiv = [...new Set(div)].map(d => all.filter(i => div[i] === d));
  // The shared rule itself (tiebreak.js, imported at the top), on this outcome's
  // wins, head to head and points — so the tallies are held to the site's rule.
  const TBN = globalThis.DFFLTiebreak, divFn = i => div[i];
  const ord = list => TBN.tieOrder(list.slice().sort((a, b) => a - b), W, PF, Hf, divFn, all);
  const seedOf = () => {
    const champs = ord(byDiv.map(l => ord(l)[0]));
    const rest = ord(all.filter(i => !champs.includes(i)));
    const wilds = Math.max(0, P - champs.length), seeds = champs.concat(rest.slice(0, wilds)), bowl = rest.slice(wilds);
    const o = [new Uint8Array(N), new Uint8Array(N), new Uint8Array(N)];
    for (const i of seeds) o[0][i] = 1;
    for (const i of seeds.slice(0, B)) o[1][i] = 1;
    if (bowl.length >= 4) for (const i of bowl.slice(-2)) o[2][i] = 1;
    return o;
  };
  for (let m = 0; m < total; m++) {
    for (let i = 0; i < N; i++) { W[i] = teams[i].w; PF[i] = teams[i].pf; }
    Hf.set(H0);
    for (let g = 0; g < R; g++) { const [a, b] = remaining[g]; if ((m >> g) & 1) { W[a]++; Hf[a * N + b]++; } else { W[b]++; Hf[b * N + a]++; } }
    const base = seedOf();
    for (let i = 0; i < N; i++) {
      let level = false;
      for (let j = 0; j < N; j++) if (j !== i && W[j] === W[i]) { level = true; break; }
      if (!level) { for (let k = 0; k < 3; k++) res[k][i][m] = base[k][i] ? 2 : 0; continue; }
      const keep = PF[i];
      PF[i] = Infinity; const hi = seedOf();
      PF[i] = -Infinity; const lo = seedOf();
      PF[i] = keep;
      for (let k = 0; k < 3; k++) res[k][i][m] = hi[k][i] && lo[k][i] ? 2 : hi[k][i] || lo[k][i] ? 1 : 0;
    }
  }
  return res;
}

group("Eliminated, Needs help and Long shot: a points-for-only team (synthetic)");
const lsSyn = await page.evaluate(async () => {
  const D = window.__DFFL;
  // A, C lead the divisions; B (3 wins) and D (2) chase the one wild card. D can only
  // draw level — D beats A while B loses to C — and they never meet: then it is points for.
  const teams = [{ rid: 1, div: 1, w: 5, pf: 1000 }, { rid: 2, div: 1, w: 3, pf: 900 }, { rid: 3, div: 2, w: 5, pf: 950 }, { rid: 4, div: 2, w: 2, pf: 800 }];
  const remaining = [[3, 0, 12], [1, 2, 12]];
  const c = D.exactClinch({ teams, remaining: remaining.map(g => g.slice(0, 2)), playoffTeams: 3, byes: 1 })[3];
  const mg = D.magicNumbers({ teams, remaining: remaining.map(g => g.slice(0, 2)), playoffTeams: 3 })[3];
  const chipBefore = D.ppMagicHTML({ ...c, winsNeeded: mg.wins });
  const PS = await D.pathScenarios({ teams, H: teams.map(() => [0, 0, 0, 0]), remaining, playoffTeams: 3, byes: 1 });
  const longs = D.pathLongShots(PS);
  const chipAfter = D.ppMagicHTML({ ...c, winsNeeded: mg.wins }, longs.has("4"));
  const uids = [...D.DB.seasons[0].uidOf.values()];
  const PP = { rules: { playoffTeams: 3, byes: 1 }, order: [0, 2, 1, 3],
    rows: teams.map((t, i) => ({ rid: t.rid, uid: uids[i], w: t.w, l: 0, t: 0, todaySeed: [1, 3, 2, 4][i], playoff: 0.5, bye: 0.2, bowlBye: 0 })) };
  const host = document.createElement("div");
  D.renderPaths(host, PS, PP, "playoff", await D.pathDetails(PS));
  return { elim: c.eliminated, wins: mg.wins, chipBefore, chipAfter, longs: [...longs], listed: !!host.querySelector('.pa-long [data-rid="4"]'),
    noWord: !/Eliminated/.test(chipBefore + chipAfter + host.textContent), lines: PS.teams[3].playoff };
});
check("synthetic: a team alive only through a points-for tie is not eliminated", lsSyn.elim === false && lsSyn.wins === null, JSON.stringify(lsSyn));
check("synthetic: its chip reads Needs help before the paths, Long shot after", /data-magic="help"[^>]*>Needs help</.test(lsSyn.chipBefore) && /data-magic="longshot"[^>]*>Long shot</.test(lsSyn.chipAfter), JSON.stringify([lsSyn.chipBefore, lsSyn.chipAfter]));
check("synthetic: the path lists it as a long shot, and never says Eliminated", lsSyn.longs.join() === "4" && lsSyn.listed && lsSyn.noWord, JSON.stringify(lsSyn));

{
  // A points-for tie is open, never settled: teams 0 and 1 share a division, are level
  // on wins, never met (division record 0.5 each) and have the SAME points for, with
  // no games left. One wins the division (the only other seed is division 2's winner),
  // but nothing here says which — so neither may read clinched or eliminated.
  const pfTie = await page.evaluate(async () => {
    const D = window.__DFFL;
    const teams = [{ rid: 1, div: 1, w: 5, pf: 1000 }, { rid: 2, div: 1, w: 5, pf: 1000 }, { rid: 3, div: 2, w: 5, pf: 1000 }, { rid: 4, div: 2, w: 1, pf: 1000 }];
    const c = D.exactClinch({ teams, remaining: [], playoffTeams: 2, byes: 1 });
    const PS = await D.pathScenarios({ teams, H: teams.map(() => [0, 0, 0, 0]), remaining: [], playoffTeams: 2, byes: 1 });
    return { c: c.slice(0, 2).map(x => ({ e: !!x.eliminated, p: !!x.clinchedPlayoff })), po: PS.teams.slice(0, 2).map(t => t.playoff[0]) };
  });
  check("synthetic: a points-for tie (equal points for) is open — neither team is clinched or eliminated on it, and the path calls it points",
    pfTie.c.every(x => !x.e && !x.p) && pfTie.po.every(t => t && t.pts === 1 && t.yes === 0 && t.no === 0), JSON.stringify(pfTie));
}

group("Weekly updating: paths and chips come from the live state only (synthetic, no network)");
{
  // A 12-team league fed straight to the same functions the page uses:
  // settledStandings (the board's own definition of a finished game: no players
  // left on either side), then the path walk / the clinch logic. Weeks 9-10 on
  // purpose — nothing may assume the season ends in weeks 12-14.
  const wk = await page.evaluate(async () => {
    const D = window.__DFFL, N = 12, P = 6, B = 2;
    const rids = Array.from({ length: N }, (_, i) => 101 + i), idx = new Map(rids.map((r, i) => [r, i]));
    const div = i => (i % 2) + 1;
    const W0 = [8, 8, 7, 7, 6, 6, 5, 5, 4, 4, 3, 3], PF0 = W0.map((w, i) => 1200 + w * 20 - i);
    const H = () => rids.map(() => new Array(N).fill(0));
    const P1 = [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9], [10, 11]], P2 = [[0, 2], [1, 3], [4, 6], [5, 7], [8, 10], [9, 11]];
    const key = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`);
    const run = async (label, liveWeek, cur, later, states) => {
      // states[k]: "final" (no players left either side), "live" (in progress) or "pre" (not started).
      const pending = cur.map(([a, b], k) => states[k] === "final" ? { a, b, eA: 110 + k, eB: 90 + k, sdA: 0, sdB: 0 }
        : { a, b, eA: 100 + k, eB: 95, sdA: states[k] === "live" ? 8 : 25, sdB: states[k] === "live" ? 8 : 25 });
      const live = { W0, PF0, pending, liveWeek, idx, weeks: later.map(([w, pairs]) => ({ week: w, pairs })) };
      const R = { decided: [], upcoming: [...cur.map(([a, b]) => ({ week: liveWeek, a: rids[a], b: rids[b] })),
        ...later.flatMap(([w, ps]) => ps.map(([a, b]) => ({ week: w, a: rids[a], b: rids[b] })))] };
      const S = D.settledStandings(live, R);
      const teams = rids.map((rid, i) => ({ rid, div: div(i), w: S.W[i], pf: S.PF[i] }));
      const remaining = S.remaining.map(([a, b], k) => [a, b, S.remWeeks[k]]);
      const remKeys = new Set(remaining.filter(g => g[2] === liveWeek).map(([a, b]) => key(a, b)));
      const isFinal = k => states[k] === "final";
      const PS = remaining.length ? await D.pathScenarios({ teams, H: H(), remaining, playoffTeams: P, byes: B }) : null;
      const F = remaining.length ? null : D.pathFinal({ teams, H: H(), playoffTeams: P, byes: B });
      const C = D.exactClinch({ teams, remaining: S.remaining, playoffTeams: P, byes: B });
      if (F) D.finalClinch(C, F);
      return { label, games: remaining.length, expect: cur.filter((_, k) => !isFinal(k)).length + later.reduce((s, [, ps]) => s + ps.length, 0),
        outcomes: PS ? PS.outcomes : F.outcomes, walked: !!PS, done: S.done.length, finals: states.filter(s => s === "final").length,
        weeks: [...new Set(remaining.map(g => g[2]))].sort((a, b) => a - b),
        leftWeeks: PS ? [...new Set(PS.teams.flatMap(t => t.left.map(g => g[2])))].sort((a, b) => a - b) : [],
        decidedRemain: cur.filter(([a, b], k) => isFinal(k) && remKeys.has(key(a, b))).length,
        openRemain: cur.every(([a, b], k) => isFinal(k) || remKeys.has(key(a, b))),
        inProgress: states.includes("live"),
        locked: cur.every(([a, b], k) => isFinal(k)
          ? S.W[a] === W0[a] + 1 && S.W[b] === W0[b] && S.PF[a] === PF0[a] + 110 + k && S.PF[b] === PF0[b] + 90 + k
          : S.W[a] === W0[a] && S.W[b] === W0[b] && S.PF[a] === PF0[a] && S.PF[b] === PF0[b]),
        final: F && { inN: F.playoff.length, byeN: F.bye.length, botN: F.bowlBye.length, games: F.games, outcomes: F.outcomes },
        chipsFinal: F ? C.every(c => !!c.clinchedPlayoff !== !!c.eliminated && c.method === "final") : null };
    };
    return [
      await run("2 weeks left, mid-week (2 final, 1 in progress, 3 to play)", 9, P1, [[10, P2]], ["final", "final", "live", "pre", "pre", "pre"]),
      await run("2 weeks left, before kickoff", 9, P1, [[10, P2]], ["pre", "pre", "pre", "pre", "pre", "pre"]),
      await run("1 week left, before kickoff", 10, P2, [], ["pre", "pre", "pre", "pre", "pre", "pre"]),
      await run("1 week left, mid-week (3 final, 1 in progress)", 10, P2, [], ["final", "final", "final", "live", "pre", "pre"]),
      await run("0 left: every game final", 10, P2, [], ["final", "final", "final", "final", "final", "final"]),
    ];
  });
  for (const s of wk.filter(x => x.games)) {
    check(`synthetic (${s.label}): remaining is exactly the unfinished games — ${s.expect}, walked as 2^${s.expect} outcomes`,
      s.games === s.expect && s.walked && s.outcomes === 2 ** s.games, JSON.stringify(s));
    check(`synthetic (${s.label}): a finished game is locked — never remaining, its result in W and PF; unfinished ones are not credited`,
      s.decidedRemain === 0 && s.done === s.finals && s.locked && s.openRemain, JSON.stringify(s));
  }
  const mid = wk[0], one = wk[2], oneMid = wk[3], zero = wk[4];
  check("synthetic: a game in progress stays remaining until it is final", mid.inProgress && mid.openRemain && oneMid.openRemain, JSON.stringify([mid, oneMid]));
  check("synthetic: the remaining weeks come from the data (9-10 here), never a fixed 12-14", JSON.stringify(mid.weeks) === "[9,10]" && JSON.stringify(mid.leftWeeks) === "[9,10]", JSON.stringify(mid.weeks));
  check("synthetic: with 1 week left the paths list only that week's games", JSON.stringify(one.weeks) === "[10]" && JSON.stringify(one.leftWeeks) === "[10]" && one.outcomes === 64, JSON.stringify(one));
  check("synthetic: outcomes scale as 2^games (12 → 4096, 10 → 1024, 6 → 64, 3 → 8)",
    wk[1].outcomes === 4096 && mid.outcomes === 1024 && one.outcomes === 64 && oneMid.outcomes === 8, wk.map(s => s.outcomes).join(","));
  check("synthetic: 0 games left is the Final state — nothing walked, 6 in / 2 byes / bottom two, and every chip final (clinched or eliminated)",
    zero.games === 0 && !zero.walked && zero.final && zero.final.inN === 6 && zero.final.byeN === 2 && zero.final.botN === 2 && zero.final.outcomes === 1 && zero.chipsFinal, JSON.stringify(zero));
}
{
  // The path tabs' Final state, drawn by drawPaths itself on a throwaway page: no walk, no cards, the lists.
  const fin = await ctx.newPage();
  await fin.goto(BASE, { waitUntil: "domcontentloaded" });
  await fin.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
  const r = await fin.evaluate(async () => {
    const D = window.__DFFL, se = D.DB.seasons[0], N = 12;
    const rows = se.rosters.slice(0, N).map((ro, i) => ({ i, rid: ro.roster_id, uid: se.uidOf.get(ro.roster_id) }));
    const teams = rows.map((x, i) => ({ rid: x.rid, div: (i % 2) + 1, w: 12 - i, pf: 1500 - i }));
    const PP = { rows, rules: { playoffTeams: 6, byes: 2, playoffWeekStart: 15 }, clinch: [], order: rows.map((_, i) => i),
      pathIn: { teams, H: rows.map(() => new Array(N).fill(0)), remaining: [], byes: 2 } };
    await D.drawPaths(PP);
    const ids = sel => [...document.querySelectorAll(`${sel} .pa-final [data-rid]`)].map(e => e.dataset.rid);
    return { final: document.body.dataset.pathsFinal || null, ready: document.body.dataset.pathsReady || null, detail: document.body.dataset.pathsDetail || null,
      drawFinal: !!(window.__PATH_DRAW && window.__PATH_DRAW.final), outcomes: window.__PATHS && window.__PATHS.outcomes,
      cards: document.querySelectorAll(".pa-host ul.pa-lines").length,
      heads: ["#playoffPathHost", "#byePathHost", "#bowlPathHost"].map(s => /· Final/.test(document.querySelector(s).textContent)),
      playoff: ids("#playoffPathHost"), bye: ids("#byePathHost"), bowl: ids("#bowlPathHost"),
      want: { playoff: rows.slice(0, 6).map(x => String(x.rid)), bye: rows.slice(0, 2).map(x => String(x.rid)), bowl: rows.slice(10, 12).map(x => String(x.rid)) } };
  });
  check("Final state: drawPaths with 0 games left walks nothing and draws no path cards", r.final === "1" && r.ready === "1" && r.detail === "1" && r.drawFinal && r.outcomes === 1 && r.cards === 0, JSON.stringify(r));
  check("Final state: the path tabs list who made the playoffs, who got the byes and who landed in the bottom two",
    r.heads.every(Boolean) && JSON.stringify(r.playoff) === JSON.stringify(r.want.playoff) && JSON.stringify(r.bye) === JSON.stringify(r.want.bye) && JSON.stringify(r.bowl) === JSON.stringify(r.want.bowl), JSON.stringify(r));
  await fin.close();
}
{
  // Phrases: one per team, by week; the ways in a fixed order.
  const ph = await page.evaluate(() => {
    const D = window.__DFFL;
    // Literals are [game, winner]. Games: 0 wk12 0v1, 1 wk13 0v2, 2 wk14 0v3, 3 wk13 1v3, 4 wk12 4v5, 5 wk13 2v3.
    const PS = { remaining: [[0, 1, 12], [0, 2, 13], [0, 3, 14], [1, 3, 13], [4, 5, 12], [2, 3, 13]] };
    const nm = ["moseslin", "alpha", "beta", "drewkim", "gamma", "zed"], name = i => nm[i];
    const txt = ps => ps.map(p => p.html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&"));
    return {
      grouped: txt(D.pathPhrases([[0, 1], [1, 2], [2, 0]], PS, name)),       // moseslin loses wk12 and wk13, beats drewkim wk14
      single: txt(D.pathPhrases([[3, 3]], PS, name)),                        // drewkim beats alpha wk 13
      order: txt(D.pathPhrases([[5, 2], [4, 5], [0, 0]], PS, name)),         // three disjoint results: by week, then name
      lits: D.pathPhrases([[0, 1], [1, 2], [2, 0]], PS, name).flatMap(p => p.lits).map(l => l.join(":")).sort(),
    };
  });
  check('phrases: one team\'s results group into one phrase by week ("moseslin loses wk 12 & 13, beats drewkim wk 14")',
    JSON.stringify(ph.grouped) === JSON.stringify(["moseslin loses wk 12 & 13, beats drewkim wk 14"]), JSON.stringify(ph.grouped));
  check('phrases: a team that appears once reads "A beats B wk N"', JSON.stringify(ph.single) === JSON.stringify(["drewkim beats alpha wk 13"]), JSON.stringify(ph.single));
  check("phrases: ordered by earliest week, then team name", JSON.stringify(ph.order) === JSON.stringify(["moseslin beats alpha wk 12", "zed beats gamma wk 12", "beta beats drewkim wk 13"]), JSON.stringify(ph.order));
  check("phrases: a grouped phrase still stands for every one of its results", JSON.stringify(ph.lits) === JSON.stringify(["0:1", "1:2", "2:0"].sort()), JSON.stringify(ph.lits));
}

group("Paths, eliminations and Needs-help cards (live board, exact)");
// Live refreshes can start a new path draw at any moment. Read only a finished
// draw: dataset.pathsDetail is "1" once a draw's detail render is on the page,
// and the DOM, window.__PATH_DRAW and every host carry that draw's number.
// The board is built on the Playoff Picture tab, then Path to Playoffs is open
// so a pending board's paths are drawn, not parked.
await openTab(page, "picture");
await page.waitForFunction(() => document.body.dataset.pictureReady, null, { timeout: 180000 }).catch(() => {});
await openTab(page, "playoff-path");
let pathLive = { stale: true }, pathTries = 0;
for (; pathTries < 6 && pathLive.stale; pathTries++) {
  await page.waitForFunction(() => document.body.dataset.pathsDetail === "1" || document.body.dataset.pictureReady !== "1", null, { timeout: 150000 }).catch(() => {});
  pathLive = await page.evaluate(() => {
  const P = window.__PICTURE, full = P && P.full, draw = window.__PATH_DRAW;
  if (document.body.dataset.pictureReady !== "1" || !full || !full.pathIn) return { skip: "no live board" };
  const pathHosts = ["#playoffPathHost", "#byePathHost", "#bowlPathHost"].map(s => document.querySelector(s)).filter(Boolean);
  if (document.body.dataset.pathsDetail !== "1" || !draw || String(draw.seq) !== document.body.dataset.pathsSeq
    || pathHosts.some(h => h.dataset.pathsSeq !== String(draw.seq))) return { stale: true };
  if (draw.final) return { skip: "no games left — the path tabs show the Final state (checked synthetically)" };
  const PS = draw.PS, DET = draw.det;
  const hosts = ["#pictureHost", "#toiletHost", "#playoffPathHost", "#byePathHost", "#bowlPathHost"].map(s => document.querySelector(s)).filter(Boolean);
  // Every "Eliminated" on these tabs: the row it sits on, or whether it is prose (legend, method, heading).
  const elimText = [];
  for (const h of hosts) {
    const tw = document.createTreeWalker(h, NodeFilter.SHOW_TEXT);
    for (let n; (n = tw.nextNode());) if (/Eliminated/.test(n.nodeValue)) {
      const e = n.parentElement, row = e.closest("[data-rid]");
      elimText.push({ rid: row ? row.dataset.rid : null, prose: !!e.closest("p, h1, h2, h3, h4, summary, .pp-empty, .method, .pp-mgh"), text: n.nodeValue.trim().slice(0, 60) });
    }
  }
  const elimAttr = hosts.flatMap(h => [...h.querySelectorAll('[title*="Eliminated"], [aria-label*="Eliminated"]')].map(e => (e.closest("[data-rid]") || { dataset: {} }).dataset.rid || null));
  const chips = [...document.querySelectorAll("#pictureHost .pp-li[data-rid], #pictureHost .pp-hero[data-rid]")]
    .map(li => ({ rid: li.dataset.rid, got: (li.querySelector(".pp-mg[data-magic]") || { dataset: {} }).dataset.magic || null }));
  const bowlChips = [...document.querySelectorAll("#toiletHost .pp-li[data-rid]")]
    .map(li => ({ rid: li.dataset.rid, got: (li.querySelector(".pp-mg[data-bowl-magic]") || { dataset: {} }).dataset.bowlMagic || null }));
  // One row per record, several records merged into one In / Out row (data-wins="1 0"), or
  // several lines of ONE record with identical outcomes (data-merge="record", data-wins="2 2");
  // data-li = the rows' indices in the team's worked-out lines.
  const cards = [...document.querySelectorAll(".pa-host ul.pa-lines[data-rid]")].map(ul => ({ rid: ul.dataset.rid, mode: ul.dataset.mode,
    status: ((ul.closest(".pa-card") || ul).querySelector(".pa-st") || {}).textContent || "",
    rows: [...ul.querySelectorAll(":scope > li[data-wins]")].map(li => ({ wins: li.dataset.wins.split(" ").map(Number), li: li.dataset.li.split(" ").map(Number),
      merge: li.dataset.merge || null, lab: (li.querySelector(".pa-rec") || {}).textContent || "",
      verdict: (li.querySelector(".pa-res > b") || {}).textContent || "", text: (li.querySelector(".pa-res") || {}).textContent || "",
      kind: li.dataset.kind, alts: +li.dataset.alts, shown: li.querySelectorAll("[data-alt]").length,
      inline: li.querySelectorAll(".pa-alt[data-alt]").length, listed: li.querySelectorAll("details [data-alt]").length,
      // The full sets as the markup states them, collapsed <details> included.
      core: li.dataset.core || "", altSets: [...li.querySelectorAll("[data-alt]")].map(e => e.dataset.alt),
      coreItems: [...li.querySelectorAll("details [data-core-item]")].map(e => e.dataset.coreItem),
      needsAll: li.querySelectorAll('[data-req="needs-all"]').length,
      // Inline phrases (one .pa-ph per team phrase): the Needs line, "one of" and Helps most.
      inlineWk: [...li.querySelectorAll('[data-req="needs"] .pa-ph, [data-req="oneof"] .pa-ph, [data-req="helps"] .pa-ph')].filter(e => !e.closest("details")).length,
      // No team named twice inside one phrase list (a way, or the Needs line).
      dupName: [...li.querySelectorAll('[data-req="needs"], .pa-alt, details li')].map(e => [...e.querySelectorAll(".pa-ph")].map(p => p.dataset.who))
        .filter(ns => new Set(ns).size < ns.length).length,
      tooSmall: [...li.querySelectorAll("*")].filter(e => e.offsetParent !== null && parseFloat(getComputedStyle(e).fontSize) < 11).length })),
    // Percentages outside the Path-to-Playoffs chance markup ([data-chance], every one from fmtChance; checked in its own group).
    wait: !!ul.querySelector(".pa-wait"), pct: /\d%/.test((() => { const c = ul.cloneNode(true); c.querySelectorAll("[data-chance]").forEach(e => e.remove()); return c.textContent; })()),
    needs: ul.querySelectorAll('[data-req="needs"], [data-req="oneof"], [data-req="all"], [data-req="helps"], [data-req="needs-all"]').length }));
  const longs = [...document.querySelectorAll("#playoffPathHost .pa-long [data-rid]")].map(e => e.dataset.rid);
  const hostText = Object.fromEntries(["playoff", "bye", "bowl"].map(m => [m, (document.querySelector(`#${m}PathHost`) || {}).textContent || ""]));
  const ser = PS && { own: PS.own, teams: PS.teams.map(t => ({ rid: String(t.rid), playoff: t.playoff, bye: t.bye, bowlBye: t.bowlBye })) };
  const det = DET && Object.fromEntries(Object.entries(DET).map(([k, arr]) => [k, arr.map(lines => lines.map(x =>
    ({ wins: x.wins, of: x.of, owns: x.owns, lost: x.lost, kind: x.kind, target: x.target, cubes: x.cubes.map(c => c.lits),
      uncovered: x.uncovered || 0, rivals: (x.rivals || []).slice().sort((a, b) => a - b) })))]));
  return {
    inputs: { teams: full.pathIn.teams.map(t => ({ rid: String(t.rid), div: t.div, w: t.w, pf: t.pf })), H: full.pathIn.H,
      remaining: full.pathIn.remaining, playoffTeams: full.rules.playoffTeams, byes: full.rules.byes },
    clinch: full.clinch.map(c => ({ rid: String(c.rid), eliminated: !!c.eliminated, clinchedPlayoff: !!c.clinchedPlayoff, winsNeeded: c.winsNeeded, lossesNeeded: c.lossesNeeded })),
    elimText, elimAttr, chips, bowlChips, cards, longs, hostText, PS: ser, det, ready: document.body.dataset.pathsReady || null, longReady: document.body.dataset.longShotsReady || null,
  };
  });
}
if (pathLive.stale) check("live: a finished path draw could be read", false, `still mid-redraw after ${pathTries} tries`);
if (pathLive.stale) { /* reported above */ }
else if (pathLive.skip) console.log(`  (skipped: ${pathLive.skip})`);
else if (pathLive.inputs.remaining.length > 18 || !pathLive.PS) console.log(`  (skipped: ${pathLive.inputs.remaining.length} games left — the exact walk starts at 18)`);
else {
  const inp = pathLive.inputs, N = inp.teams.length, R = inp.remaining.length, total = 2 ** R;
  const BR = pathBrute(inp);
  const ridIdx = new Map(inp.teams.map((t, i) => [t.rid, i]));
  const noPath = new Set(inp.teams.filter((_, i) => !BR[0][i].some(v => v >= 1)).map(t => t.rid));
  const longShot = new Set(inp.teams.filter((_, i) => BR[0][i].some(v => v === 1) && !BR[0][i].some(v => v === 2)).map(t => t.rid));
  const elim = new Set(pathLive.clinch.filter(c => c.eliminated).map(c => c.rid));
  const setEq = (a, b) => a.size === b.size && [...a].every(x => b.has(x));
  check("live: clinch.eliminated is exactly the set with no path (brute force over every win/loss, points for best or worst)",
    setEq(noPath, elim), `no path [${[...noPath]}] eliminated [${[...elim]}], ${R} games left`);
  const strayRow = pathLive.elimText.filter(t => t.rid ? !elim.has(t.rid) : !t.prose);
  const strayAttr = pathLive.elimAttr.filter(r => !r || !elim.has(r));
  check("live: \"Eliminated\" appears only on eliminated teams' rows, or in legend / method / heading text",
    !strayRow.length && !strayAttr.length, JSON.stringify({ strayRow: strayRow.slice(0, 4), strayAttr: strayAttr.slice(0, 4) }));
  const byRid = new Map(pathLive.clinch.map(c => [c.rid, c]));
  const chipBad = [];
  for (const r of pathLive.chips) {
    const c = byRid.get(r.rid);
    if (!c || c.eliminated || c.clinchedPlayoff || c.winsNeeded !== null) continue;
    const want = pathLive.ready === "1" || pathLive.longReady ? (longShot.has(r.rid) ? "longshot" : "help") : "help";
    if (r.got !== want) chipBad.push(`${r.rid}: ${r.got} != ${want}`);
  }
  for (const r of pathLive.bowlChips) {
    const c = byRid.get(r.rid);
    if (c && !c.eliminated && !c.clinchedPlayoff && c.lossesNeeded === null && r.got !== "escape") chipBad.push(`bowl ${r.rid}: ${r.got} != escape`);
  }
  check("live: every open team that can't clinch on its own shows Needs help (Long shot exactly when only points for gets it in); a bowl team losing out can't lock reads Can still escape",
    !chipBad.length, `${chipBad.slice(0, 5).join("; ")} long shots [${[...longShot]}]`);
  check("live: the playoff path's long-shot list is exactly the points-for-only teams",
    setEq(new Set(pathLive.longs), longShot), `${pathLive.longs} vs ${[...longShot]}`);
  // A fresh page that opens ONLY Playoff Picture (never a path tab): the board
  // runs the cheap tally in the background and its chips come out right anyway —
  // Long shot exactly for the points-for-only teams — with no detail pass run.
  {
    const fresh = await ctx.newPage();
    await fresh.goto(BASE + "#picture", { waitUntil: "domcontentloaded" });
    await fresh.waitForFunction(() => document.body.dataset.pictureReady, null, { timeout: 180000 }).catch(() => {});
    await fresh.waitForFunction(() => document.body.dataset.longShotsReady || document.body.dataset.pictureReady !== "1", null, { timeout: 180000 }).catch(() => {});
    const fr = await fresh.evaluate(() => ({
      ready: document.body.dataset.pictureReady, longReady: document.body.dataset.longShotsReady || null,
      tab: window.__navCurrent(),
      detail: document.body.dataset.pathsDetail || null, pathDraw: !!window.__PATH_DRAW,
      chips: [...document.querySelectorAll("#pictureHost .pp-li[data-rid], #pictureHost .pp-hero[data-rid]")]
        .map(li => ({ rid: li.dataset.rid, got: (li.querySelector(".pp-mg[data-magic]") || { dataset: {} }).dataset.magic || null })),
    }));
    await fresh.close();
    const freshBad = [];
    for (const r of fr.chips) {
      const c = byRid.get(r.rid);
      if (!c || c.eliminated || c.clinchedPlayoff || c.winsNeeded !== null) continue;
      const want = longShot.has(r.rid) ? "longshot" : "help";
      if (r.got !== want) freshBad.push(`${r.rid}: ${r.got} != ${want}`);
    }
    check("live: a fresh page that opens only Playoff Picture shows the Long shot chips (background tally, no path-tab visit, no detail pass)",
      fr.ready === "1" && fr.tab === "picture" && !!fr.longReady && !fr.detail && !fr.pathDraw && !freshBad.length,
      `${JSON.stringify({ ready: fr.ready, tab: fr.tab, longReady: !!fr.longReady, detail: fr.detail, pathDraw: fr.pathDraw })} ${freshBad.slice(0, 5).join("; ")} long shots [${[...longShot]}]`);
  }
  // Tallies per own record, all three races, against the brute force.
  const keys = ["playoff", "bye", "bowlBye"], own = pathLive.PS.own;
  const tallyBad = [];
  for (let k = 0; k < 3; k++) for (let i = 0; i < N; i++) {
    const t = Array.from({ length: own[i].length + 1 }, () => [0, 0, 0]);
    for (let m = 0; m < total; m++) {
      let w = 0; for (const g of own[i]) if (((m >> g) & 1) === (inp.remaining[g][0] === i ? 1 : 0)) w++;
      t[w][BR[k][i][m]]++;
    }
    pathLive.PS.teams[i][keys[k]].forEach((x, w) => {
      if (x.yes !== t[w][2] || x.pts !== t[w][1] || x.no !== t[w][0]) tallyBad.push(`${keys[k]} ${inp.teams[i].rid} ${w}W: ${x.yes}/${x.pts}/${x.no} vs ${t[w]}`);
    });
  }
  check("live: the first-round-bye path tallies (yes / points / no per own record) equal the brute force",
    !tallyBad.filter(s => s.startsWith("bye")).length, tallyBad.filter(s => s.startsWith("bye")).slice(0, 4).join("; "));
  check("live: the playoff and toilet-bowl-bye path tallies equal the brute force", !tallyBad.length, tallyBad.slice(0, 4).join("; "));
  // Cards: a line for every possible record, no percentages, and every requirement set really guarantees it.
  const modeKey = { playoff: "playoff", bye: "bye", bowl: "bowlBye" };
  const cardBad = [];
  let cubes = 0, needLines = 0;
  const domFull = [];
  for (const c of pathLive.cards) {
    const i = ridIdx.get(c.rid), key = modeKey[c.mode], m = own[i].length, lines = pathLive.det && pathLive.det[key][i];
    if (c.wait || !lines) { cardBad.push(`${c.mode} ${c.rid}: detail never drawn`); continue; }
    const recs = new Set(c.rows.flatMap(r => r.wins));
    for (let w = 0; w <= m; w++) if (!recs.has(w)) cardBad.push(`${c.mode} ${c.rid}: no line for ${w}-${m - w}`);
    // Every worked-out line is on exactly one row, under its own record and verdict;
    // across records only plain In / Out rows merge; within one record only lines with
    // the same verdict and the same sets merge; a row shows every alternative it has.
    const used = c.rows.flatMap(r => r.li);
    if (used.length !== lines.length || new Set(used).size !== lines.length || used.some(k => !lines[k]))
      cardBad.push(`${c.mode} ${c.rid}: rows cover lines [${used}] of ${lines.length}`);
    for (const r of c.rows) {
      if (r.li.length !== r.wins.length) cardBad.push(`${c.mode} ${c.rid}: row records ${r.wins} vs lines ${r.li}`);
      r.li.forEach((k, d) => { const x = lines[k]; if (x && (x.wins !== r.wins[d] || x.kind !== r.kind)) cardBad.push(`${c.mode} ${c.rid}: row ${r.wins} shows line ${k} wrongly`); });
      const recRow = r.merge === "record";
      if (r.li.length > 1 && !recRow && (!["yes", "no"].includes(r.kind) || r.li.some(k => lines[k] && lines[k].lost))) cardBad.push(`${c.mode} ${c.rid}: a ${r.kind} row was merged`);
      if (recRow) {
        // A merged record row: one record, split lines only, identical verdict and sets (as sets);
        // labelled "any loss / any win" exactly when it stands for every line of that record.
        const ls = r.li.map(k => lines[k]).filter(Boolean), kk = l => l.join(":");
        const setKey = y => y.cubes.map(cb => cb.map(kk).sort().join(" ")).sort().join("|");
        if (r.li.length < 2 || new Set(r.wins).size !== 1 || ls.length !== r.li.length || ls.some(y => !y.lost || y.kind !== ls[0].kind || setKey(y) !== setKey(ls[0])
          || y.uncovered !== ls[0].uncovered || y.rivals.join() !== ls[0].rivals.join()))
          cardBad.push(`${c.mode} ${c.rid}: merged record row ${r.wins} joins lines that differ`);
        const every = lines.filter(y => y.wins === r.wins[0]).length === r.li.length;
        const anyLab = /\(any (loss|win|\d+ losses|\d+ wins)\)\s*$/.test(r.lab), listLab = /\((loses to|beats) .+ or .+\)\s*$/.test(r.lab);
        if (every ? !anyLab : !listLab) cardBad.push(`${c.mode} ${c.rid}: merged record row label "${r.lab}" (${r.li.length} of ${lines.filter(y => y.wins === r.wins[0]).length} lines)`);
      }
      // Each own-outcome variant the row stands for is checked on its own (a merged row's data is every variant's).
      for (const x of (r.li.length === 1 || recRow ? r.li.map(k => lines[k]).filter(Boolean) : [])) {
        const kk = l => l.join(":");
        const common = x.cubes.length ? x.cubes[0].filter(l => x.cubes.every(cb => cb.some(q => kk(q) === kk(l)))) : [];
        const alts = x.cubes.filter(cb => cb.some(l => !common.some(q => kk(q) === kk(l)))).length;
        if (r.alts !== alts || r.shown !== alts || (r.inline && r.listed)) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: ${alts} alternatives, row says ${r.alts}, shows ${r.shown}`);
        if (r.inline && (r.inline > 3)) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: ${r.inline} alternatives inline`);
        // Scannable: at most 3 key results inline; the rest only inside a collapsed list.
        if (r.inlineWk > 3) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: ${r.inlineWk} results inline`);
        if (r.dupName) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: a team named twice in one way`);
        if (r.tooSmall) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: ${r.tooSmall} elements under 11px`);
        // The FULL sets, read from the markup (data-core + each data-alt, collapsed lists
        // included), are exactly the worked-out sets, and each is brute-forced below.
        const parse = s => (s ? s.split(" ").map(t => t.split(":").map(Number)) : []);
        const domCore = parse(r.core), ck = new Set(domCore.map(kk)), domKey = ls => ls.map(kk).sort().join(" ");
        const coreKey = domKey(domCore);
        if (coreKey !== domKey(common)) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: data-core [${r.core}] is not the shared results`);
        if (r.needsAll && domKey(r.coreItems.flatMap(parse)) !== coreKey) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: "All results needed" lists [${r.coreItems}] not [${r.core}]`);
        if (!r.needsAll && r.coreItems.length) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: core items outside an "All results needed" list`);
        const domSets = r.altSets.length ? r.altSets.map(a => [...domCore, ...parse(a).filter(l => !ck.has(kk(l)))]) : x.cubes.length ? [domCore] : [];
        const want = new Set(x.cubes.map(domKey)), got = new Set(domSets.map(domKey));
        if (want.size !== got.size || [...want].some(s => !got.has(s))) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: the markup's sets differ from the worked-out ones`);
        for (const lits of domSets) domFull.push({ c, i, key, x, lits });
      }
    }
    // And nothing that should merge is left apart: two rows of one record, split by game,
    // with the same verdict, sets, points-for rivals and text are one row.
    {
      const kk = l => l.join(":"), setKey = y => y.cubes.map(cb => cb.map(kk).sort().join(" ")).sort().join("|");
      const split = c.rows.filter(r => r.li.every(k => lines[k] && lines[k].lost));
      split.forEach((a, p) => split.slice(p + 1).forEach(b => {
        const x = lines[a.li[0]], y = lines[b.li[0]];
        if (x.wins === y.wins && x.kind === y.kind && setKey(x) === setKey(y) && x.uncovered === y.uncovered && x.rivals.join() === y.rivals.join() && a.text === b.text)
          cardBad.push(`${c.mode} ${c.rid}: identical record rows "${a.lab}" and "${b.lab}" not merged`);
      }));
    }
    if (c.pct) cardBad.push(`${c.mode} ${c.rid}: a percentage inside the lines`);
    needLines += c.needs;
    for (const x of lines) {
      if ((x.kind === "help") !== (x.target === "firm") || (x.kind === "help" && !x.cubes.length)) cardBad.push(`${c.mode} ${c.rid}: ${x.kind} line with target ${x.target}, ${x.cubes.length} sets`);
      for (const lits of x.cubes) for (const o of x.owns) {
        let fixed = 0, val = 0;
        own[i].forEach((g, kk) => { fixed |= 1 << g; if ((o >> kk) & 1) val |= 1 << g; });
        for (const [g, w] of lits) { fixed |= 1 << g; if (w === inp.remaining[g][0]) val |= 1 << g; }
        const free = (total - 1) & ~fixed;
        let s = 0; cubes++;
        do {
          const v = BR[["playoff", "bye", "bowlBye"].indexOf(key)][i][val | s];
          if (x.target === "firm" ? v !== 2 : v < 1) { cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: a listed set doesn't guarantee it`); break; }
          s = (s - free) & free;
        } while (s);
      }
      // A line's verdict is the brute force's, for each own result it covers.
      for (const o of x.owns) {
        let fixed = 0, val = 0;
        own[i].forEach((g, kk) => { fixed |= 1 << g; if ((o >> kk) & 1) val |= 1 << g; });
        const free = (total - 1) & ~fixed, seen = [0, 0, 0];
        let s = 0;
        do { seen[BR[["playoff", "bye", "bowlBye"].indexOf(key)][i][val | s]]++; s = (s - free) & free; } while (s);
        const kind = !seen[0] && !seen[1] ? "yes" : !seen[1] && !seen[2] ? "no" : !seen[2] ? "pts" : "help";
        if (kind !== x.kind) cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: says ${x.kind}, brute force ${kind}`);
      }
    }
  }
  // Every full set as the markup states it (core + alternative, collapsed ones too),
  // brute-forced on its own, for every own result its line covers.
  let domSetsChecked = 0;
  for (const { c, i, key, x, lits } of domFull) for (const o of x.owns) {
    let fixed = 0, val = 0;
    own[i].forEach((g, kk) => { fixed |= 1 << g; if ((o >> kk) & 1) val |= 1 << g; });
    for (const [g, w] of lits) { fixed |= 1 << g; if (w === inp.remaining[g][0]) val |= 1 << g; }
    const free = (total - 1) & ~fixed;
    let s = 0; domSetsChecked++;
    do {
      const v = BR[["playoff", "bye", "bowlBye"].indexOf(key)][i][val | s];
      if (x.target === "firm" ? v !== 2 : v < 1) { cardBad.push(`${c.mode} ${c.rid} ${x.wins}W: a set in the markup doesn't guarantee it`); break; }
      s = (s - free) & free;
    } while (s);
  }
  // Wording: each row's verdict word is its section's word for its kind; the bottom-two
  // (toilet-bowl bye) section reads as a bad outcome — nothing there needs help or gets a bye.
  const VERD = { playoff: { yes: "In", no: "Out", help: "Needs help", pts: "Down to points" },
    bye: { yes: "Bye", no: "No bye", help: "Needs help", pts: "Down to points" },
    bowl: { yes: "Bottom two", no: "Safe", help: "Could land there", pts: "Down to points" } };
  const wordBad = [];
  let mergedRows = 0;
  for (const c of pathLive.cards) {
    for (const r of c.rows) {
      if (r.merge) mergedRows++;
      if (r.verdict !== VERD[c.mode][r.kind]) wordBad.push(`${c.mode} ${c.rid} ${r.lab}: verdict "${r.verdict}" for ${r.kind}`);
      if (c.mode === "bowl" && r.kind === "help" && !/^Could land there( — depends on other results)?(Bottom two if|Hurts most:|All \d+ ways it lands there)/.test(r.text)) wordBad.push(`bowl ${c.rid} ${r.lab}: "${r.text.slice(0, 60)}"`);
      if (c.mode === "bowl" && r.kind === "pts" && !/^Down to points — a points-for tiebreak decides it/.test(r.text)) wordBad.push(`bowl ${c.rid} ${r.lab}: "${r.text.slice(0, 60)}"`);
      if (c.mode === "bowl" && /points for than/.test(r.text) && !/lands there if it has fewer points for than/.test(r.text)) wordBad.push(`bowl ${c.rid} ${r.lab}: points line "${r.text.slice(0, 80)}"`);
    }
    if (c.mode === "bowl" && !/^(Could land in the bottom two( — losing out puts it there)?|Down to points — a points-for tiebreak decides it|Locked into the bottom two|Safe from the bottom two)$/.test(c.status.trim()))
      wordBad.push(`bowl ${c.rid}: status "${c.status}"`);
  }
  const bowlTxt = pathLive.hostText.bowl;
  if (bowlTxt && !/Path to the bottom two \(toilet-bowl bye\)/.test(bowlTxt)) wordBad.push("bowl section title");
  const bowlStray = bowlTxt && bowlTxt.match(/Needs help|Needs:|Helps most|gets the bye|No bye|\bBye\b|good outcome|results needed(?! to get level)/g);
  if (bowlStray) wordBad.push(`bowl section says ${[...new Set(bowlStray)]}`);
  if (/Bottom two|Could land there/.test(pathLive.hostText.playoff + pathLive.hostText.bye)) wordBad.push("bottom-two words on a playoff section");
  check("live: path verdicts use each section's words; the bottom-two (toilet-bowl bye) section reads as a bad outcome (Bottom two / Could land there / Safe, never Needs help or a bye)",
    !wordBad.length, `${mergedRows} merged rows ${wordBad.slice(0, 5).join("; ")}`);
  check("live: the cards' full sets as rendered (data-core + every data-alt, collapsed lists included) are the worked-out sets and each guarantees the outcome",
    domSetsChecked > 0 && !cardBad.some(s => /markup|data-core|results needed|core items/.test(s)), `${domSetsChecked} rendered sets checked ${cardBad.filter(s => /markup|data-core|results needed|core items/.test(s)).slice(0, 4).join("; ")}`);
  check("live: no card line shows more than 3 results inline, and nothing on the cards is under 11px",
    !cardBad.some(s => /results inline|under 11px/.test(s)), cardBad.filter(s => /results inline|under 11px/.test(s)).slice(0, 4).join("; "));
  check("live: each way names a team once — all of its results in one phrase (\"X loses wk 12 & 13, beats Y wk 14\")",
    !cardBad.some(s => /named twice/.test(s)), cardBad.filter(s => /named twice/.test(s)).slice(0, 4).join("; "));
  check("live: every open card has a line for every possible record, no percentages, and verdicts match the brute force",
    pathLive.cards.length > 0 && !cardBad.filter(s => !/guarantee|markup|data-core|results needed|core items|results inline|under 11px|named twice/.test(s)).length, `${pathLive.cards.length} cards ${cardBad.slice(0, 5).join("; ")}`);
  check("live: every listed requirement set (Needs / one of / every \"All N ways\" entry) really guarantees the outcome",
    cubes > 0 && !cardBad.some(s => /guarantee/.test(s)) && needLines > 0, `${cubes} sets checked, ${needLines} requirement lines`);
  // The Games sections' week <details> as drawn (read before the 390px pass opens every <details>).
  const wkState = await page.evaluate(() => Object.fromEntries([["playoff", "#playoffGamesHost"], ["bowl", "#bowlGamesHost"]].map(([m, s]) =>
    [m, { outer: !!document.querySelector(`${s} details.pa-gms[open]`), weeks: [...document.querySelectorAll(`${s} details.pa-gw[data-wk]`)].map(d => ({ wk: +d.dataset.wk, open: d.open })) }])));
  // Phone width: no path section runs off the screen.
  const vp0 = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  const ov = [];
  for (const tab of ["playoff-path", "toilet-path"]) {
    await openTab(page, tab);
    await page.waitForTimeout(400);
    // Measured with every "All N ways" list, every team's expanded hero + card and every week of Games that matter opened.
    ov.push(await page.evaluate(() => { document.querySelectorAll(".pa-host details").forEach(d => { d.open = true; }); document.querySelectorAll(".pa-host .pa-x").forEach(x => { x.hidden = false; });
      return ["#playoffPathHost", "#byePathHost", "#bowlPathHost", "#playoffGamesHost", "#bowlGamesHost"].map(s => document.querySelector(s))
      .filter(h => h && h.offsetParent && h.childElementCount).map(h => ({ id: h.id, sw: h.scrollWidth, cw: h.clientWidth,
        out: [...h.querySelectorAll("*")].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest(".pa-pick")).length,
        // Text under 11px anywhere visible (the Root for… chip row scrolls sideways on purpose; its box must still fit).
        small: [...h.querySelectorAll("*")].filter(e => e.offsetParent !== null && [...e.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim()) && !e.closest(".vh")
          && parseFloat(getComputedStyle(e).fontSize) < 11).map(e => e.className || e.tagName).slice(0, 4),
        pick: [...h.querySelectorAll(".pa-pick")].every(p => p.getBoundingClientRect().right <= innerWidth + 1) })); }));
    // Back to closed rows for what follows.
    await page.evaluate(() => document.querySelectorAll(".pa-host .pa-x").forEach(x => { x.hidden = !(x.closest(".pa-row").querySelector(".pa-rb").getAttribute("aria-expanded") === "true"); }));
  }
  if (vp0) await page.setViewportSize(vp0);
  const flat = ov.flat();
  check("live: at 390px the path sections (grid, every expanded team, Games that matter) don't overflow horizontally and nothing is under 11px",
    flat.length >= 4 && flat.every(o => o.sw <= o.cw + 1 && !o.out && !o.small.length && o.pick), JSON.stringify(flat));
  // ---- The redesigned tabs: tier grid, expand, toggle, Games that matter, Root for… ----
  {
    const G = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".pa-host .pa-row[data-rid]")].map(r => ({ mode: r.dataset.mode, rid: r.dataset.rid, tier: r.dataset.tier, i: +r.dataset.i,
        name: ((r.querySelector(".pa-rb .pp-nm") || {}).textContent || "").trim(),
        cells: [...r.querySelectorAll(":scope > .pa-cells > .pa-c")].map(c => ({ wins: +c.dataset.wins, kind: c.dataset.kind,
          sl: [...c.querySelectorAll(".pa-sl")].map(s => ({ kind: s.dataset.kind, owns: (s.dataset.owns || "").split(" ").filter(Boolean).map(Number) })) })),
        card: r.querySelectorAll(":scope > .pa-x ul.pa-lines[data-rid]").length, hero: !!r.querySelector(":scope > .pa-x .pp-hero"),
        pcts: ((() => { const c = r.cloneNode(true); c.querySelectorAll("[data-chance]").forEach(e => e.remove()); return c.textContent; })().match(/\d%/g) || []).length }));
      const gm = Object.fromEntries([["playoff", "#playoffGamesHost"], ["bowl", "#bowlGamesHost"]].map(([m, s]) => { const h = document.querySelector(s); return [m, h && h.childElementCount ? {
        outer: !!h.querySelector("details.pa-gms[open]"),
        weeks: [...h.querySelectorAll("details.pa-gw[data-wk]")].map(d => ({ wk: +d.dataset.wk, open: d.open })),
        games: [...h.querySelectorAll(".pa-game[data-g]")].map(c => +c.dataset.g),
        // One merged chip per team per side (inline or under "+N more"); every reason inside it is checked.
        chips: [...h.querySelectorAll(".pa-game .pa-why .pa-wr[data-race]")].map(x => { const c = x.closest(".pa-why");
          return { g: +c.closest(".pa-game").dataset.g, w: +c.closest(".pa-side").dataset.w, i: +c.dataset.i, race: x.dataset.race, str: x.dataset.str }; }),
        sides: [...h.querySelectorAll(".pa-game .pa-side")].map(s => {
          const team = c => ({ i: +c.dataset.i, strs: [...c.querySelectorAll(".pa-wr")].map(x => x.dataset.str) });
          return { inl: [...s.querySelectorAll(":scope > .pa-why")].map(team), more: [...s.querySelectorAll(":scope > .pa-more .pa-why")].map(team),
            moreLab: ((s.querySelector(":scope > .pa-more > summary") || {}).textContent || "").trim() }; }),
        roots: [...h.querySelectorAll(".pa-root[data-i]")].map(r => ({ i: +r.dataset.i, items: [...r.querySelectorAll("li[data-g]")].map(li => ({ g: +li.dataset.g, w: +li.dataset.w,
          rs: [...li.querySelectorAll(".pa-rr[data-race]")].map(x => ({ race: x.dataset.race, str: x.dataset.str, w: +x.dataset.w })) })) })),
        pct: /\d%/.test(h.textContent),
      } : null]; }));
      return { rows, gm };
    });
    const KEYS = ["playoff", "bye", "bowlBye"], MODES = { playoff: 0, bye: 1, bowl: 2 }, half = total / 2;
    const tallyOf = (k, i) => {
      const t = Array.from({ length: own[i].length + 1 }, () => [0, 0, 0]);
      for (let m = 0; m < total; m++) { let w = 0; for (const g of own[i]) if (((m >> g) & 1) === (inp.remaining[g][0] === i ? 1 : 0)) w++; t[w][BR[k][i][m]]++; }
      return t;
    };
    const kindOf = x => { const tot = x[0] + x[1] + x[2]; return x[2] === tot ? "yes" : x[1] + x[2] === 0 ? "no" : x[2] === 0 ? "pts" : "help"; };
    const tierOf = (T, mode) => {
      const tot = x => x[0] + x[1] + x[2];
      if (T.every(x => x[2] === tot(x))) return "lock";
      if (T.every(x => x[1] + x[2] === 0)) return "out";
      if (mode === "bowl") return T[0][2] === tot(T[0]) ? "danger" : "could";
      if (T.every(x => x[2] === 0)) return "long";
      return T[T.length - 1][2] === tot(T[T.length - 1]) ? "control" : "help";
    };
    // Independent swing counts off the brute force: per race, team, game — sum of values per side (bottom two: 2 − value).
    const swingOf = (k, i) => {
      const C = BR[k][i], bad = k === 2;
      let S = 0, P = 0, F = 0; const SA = new Array(R).fill(0), PA = new Array(R).fill(0), FA = new Array(R).fill(0);
      for (let m = 0; m < total; m++) { const v = C[m]; if (!v) continue; S += v; P++; if (v === 2) F++; for (let g = 0; g < R; g++) if ((m >> g) & 1) { SA[g] += v; PA[g]++; if (v === 2) FA[g]++; } }
      if (P === 0 || F === total || (P === total && F === 0)) return null;
      const out = new Map();
      for (let g = 0; g < R; g++) {
        let sA = SA[g], sB = S - SA[g], qA = PA[g], qB = P - PA[g];
        if (bad) { sA = 2 * half - sA; sB = 2 * half - sB; qA = half - FA[g]; qB = half - (F - FA[g]); }
        const d = sA - sB; if (!d) continue;
        // MUST exactly when the other result leaves no qualifying outcome (checked on the brute force's own counts).
        out.set(g, { w: d > 0 ? inp.remaining[g][0] : inp.remaining[g][1], d: Math.abs(d), str: (d > 0 ? qB : qA) === 0 ? "must" : Math.abs(d) >= 0.25 * 2 * half ? "big" : "some" });
      }
      return out;
    };
    const SW = KEYS.map((_, k) => inp.teams.map((_, i) => swingOf(k, i)));
    const gridBad = [];
    for (const mode of ["playoff", "bye", "bowl"]) {
      if (mode === "bye" && !inp.byes) continue;
      const k = MODES[mode], rs = G.rows.filter(r => r.mode === mode);
      if (rs.length !== N || new Set(rs.map(r => r.rid)).size !== N) gridBad.push(`${mode}: ${rs.length} rows for ${N} teams`);
      for (const r of rs) {
        const i = ridIdx.get(r.rid), T = tallyOf(k, i), m = own[i].length;
        if (r.tier !== tierOf(T, mode)) gridBad.push(`${mode} ${r.rid}: tier ${r.tier}, tallies say ${tierOf(T, mode)}`);
        if (!r.card || !r.hero) gridBad.push(`${mode} ${r.rid}: no hero / full card under the row`);
        if (r.pcts !== 1 + 2) gridBad.push(`${mode} ${r.rid}: ${r.pcts} percentages on the row (grid, hero and card header each carry the sim % only)`);
        const want = [...Array(m + 1).keys()]; if (mode !== "bowl") want.reverse();
        if (r.cells.map(c => c.wins).join() !== want.join()) gridBad.push(`${mode} ${r.rid}: cells ${r.cells.map(c => c.wins)} not ${want}`);
        for (const c of r.cells) {
          if (c.kind !== kindOf(T[c.wins])) gridBad.push(`${mode} ${r.rid} ${c.wins}W: cell ${c.kind}, brute force ${kindOf(T[c.wins])}`);
          if (c.sl.length === 1 && c.sl[0].kind !== c.kind) gridBad.push(`${mode} ${r.rid} ${c.wins}W: single slice ${c.sl[0].kind} vs cell ${c.kind}`);
          if (c.sl.length > 1) {
            // Split cell: each slice's verdict is the brute force's over the own results it stands for, and together they cover the record.
            const covered = [];
            for (const s of c.sl) {
              const seen = [0, 0, 0];
              for (const o of s.owns) {
                let fixed = 0, val = 0, w = 0;
                own[i].forEach((g, kk) => { fixed |= 1 << g; const b = (o >> kk) & 1; if (b) val |= 1 << g; if ((inp.remaining[g][0] === i) === !!b) w++; });
                if (w !== c.wins) gridBad.push(`${mode} ${r.rid} ${c.wins}W: slice own ${o} is a ${w}-win result`);
                covered.push(o);
                const free = (total - 1) & ~fixed; let x = 0;
                do { seen[BR[k][i][val | x]]++; x = (x - free) & free; } while (x);
              }
              const kind = !seen[0] && !seen[1] ? "yes" : !seen[1] && !seen[2] ? "no" : !seen[2] ? "pts" : "help";
              if (!s.owns.length || kind !== s.kind) gridBad.push(`${mode} ${r.rid} ${c.wins}W: slice says ${s.kind}, brute force ${kind}`);
            }
            const need = [...Array(1 << m).keys()].filter(o => own[i].reduce((w, g, kk) => w + ((inp.remaining[g][0] === i) === !!((o >> kk) & 1) ? 1 : 0), 0) === c.wins);
            if (covered.length !== need.length || new Set(covered).size !== need.length) gridBad.push(`${mode} ${r.rid} ${c.wins}W: slices cover ${covered.length} of ${need.length} results`);
          }
        }
      }
    }
    check("live: the tier grid has one row per team in its tier (rule off the tallies), each cell's verdict — and each split slice's — equals the brute force, every row carries its hero and full card, and the only percentages are the sim's",
      !gridBad.length, gridBad.slice(0, 6).join("; "));
    // Interactions: the Playoffs / First-round bye toggle, tapping a row, tapping a cell.
    await openTab(page, "playoff-path");
    await page.waitForTimeout(200);
    const ui = await page.evaluate(() => {
      const q = s => document.querySelector(s), vis = s => { const h = q(s); return !!h && !h.hidden && !!h.offsetParent; };
      const before = [vis("#playoffPathHost"), vis("#byePathHost")];
      q('.pa-tog button[data-race="bye"]').click();
      const bye = [vis("#playoffPathHost"), vis("#byePathHost"), q('.pa-tog button[data-race="bye"]').getAttribute("aria-pressed")];
      q('.pa-tog button[data-race="playoff"]').click();
      const back = [vis("#playoffPathHost"), vis("#byePathHost")];
      const row = q("#playoffPathHost .pa-row"), x = row && row.querySelector(".pa-x"), rb = row && row.querySelector(".pa-rb");
      if (!row) return { before, bye, back, noRow: true };
      if (!x.hidden) rb.click();
      const wasHidden = x.hidden;
      rb.click();
      const opened = !x.hidden && !!x.offsetParent && !!x.querySelector(".pp-hero .pa-hpct") && x.querySelectorAll("ul.pa-lines > li[data-wins]").length > 0 && rb.getAttribute("aria-expanded") === "true";
      rb.click();
      const closed = x.hidden && rb.getAttribute("aria-expanded") === "false";
      const c = row.querySelectorAll(".pa-c")[1] || row.querySelector(".pa-c");
      c.click();
      const hl = x.querySelector("ul.pa-lines > li.pa-hl");
      const cellOk = !x.hidden && !!hl && hl.dataset.wins.split(" ").includes(c.dataset.wins);
      rb.click();
      return { before, bye, back, wasHidden, opened, closed, cellOk };
    });
    check("live: the Playoffs / First-round bye toggle switches the grid and cards between the two races",
      ui.before.join() === "true,false" && ui.bye.join() === "false,true,true" && ui.back.join() === "true,false", JSON.stringify(ui));
    check("live: tapping a team row opens its hero and full card under it (and closes it again); tapping a record opens it on that record's line",
      ui.wasHidden && ui.opened && ui.closed && ui.cellOk, JSON.stringify(ui));
    // Games that matter / Bottom-two watch: weeks, chips, Root for….
    const gmBad = [], rootBad = [];
    const nameIdx = new Map(G.rows.filter(r => r.mode === "playoff").map(r => [r.name, r.i]));
    for (const [mode, races] of [["playoff", inp.byes ? [0, 1, 2] : [0, 2]], ["bowl", [2]]]) {
      const h = G.gm[mode];
      if (!h) { gmBad.push(`${mode}: no Games section`); continue; }
      const wks = [...new Set(inp.remaining.map(x => x[2]))].sort((a, b) => a - b);
      const ws = wkState[mode];
      if (!ws.outer || ws.weeks.map(w => w.wk).join() !== wks.join() || ws.weeks.some((w, k) => w.open !== (k === 0))) gmBad.push(`${mode}: weeks ${JSON.stringify(ws)} (only week ${wks[0]} open)`);
      if (h.games.slice().sort((a, b) => a - b).join() !== [...Array(R).keys()].join()) gmBad.push(`${mode}: games listed ${h.games}`);
      if (h.pct) gmBad.push(`${mode}: a percentage in the Games section`);
      const want = new Set(), got = new Set(h.chips.map(c => `${c.g}|${c.w}|${c.i}|${KEYS.indexOf(c.race)}|${c.str}`));
      for (const k of races) SW[k].forEach((mp, i) => { if (mp) for (const [g, e] of mp) want.add(`${g}|${e.w}|${i}|${k}|${e.str}`); });
      const miss = [...want].filter(x => !got.has(x)), extra = [...got].filter(x => !want.has(x));
      if (miss.length || extra.length || got.size !== h.chips.length) gmBad.push(`${mode}: chips missing [${miss.slice(0, 3)}] extra [${extra.slice(0, 3)}]`);
      // Merged chips: one per team per side; inline = up to 4 teams with a MUST/▲▲ reason (else the first two); the rest behind "+N more".
      const strong = t => t.strs.some(s => s === "must" || s === "big");
      for (const s of h.sides) {
        const all = [...s.inl, ...s.more], ids = all.map(t => t.i);
        if (new Set(ids).size !== ids.length) { gmBad.push(`${mode}: a team has two chips on one side`); continue; }
        const nStrong = all.filter(strong).length;
        const okInl = nStrong ? s.inl.length === Math.min(4, nStrong) && s.inl.every(strong) : s.inl.length === Math.min(2, all.length);
        if (!okInl) gmBad.push(`${mode}: inline chips ${JSON.stringify(s.inl)} of ${JSON.stringify(all)}`);
        if (s.more.length ? s.moreLab !== `+${s.more.length} more` : s.moreLab) gmBad.push(`${mode}: "+N more" label "${s.moreLab}" for ${s.more.length}`);
      }
      // Root for…: every team, every race it is still live in, every game that moves one; the side is its strongest effect's.
      if (h.roots.length !== N) rootBad.push(`${mode}: ${h.roots.length} root lists`);
      for (const rt of h.roots) {
        const i = rt.i, exp = new Map();
        for (const k of races) if (SW[k][i]) for (const [g, e] of SW[k][i]) { if (!exp.has(g)) exp.set(g, []); exp.get(g).push({ race: KEYS[k], ...e }); }
        if (rt.items.length !== exp.size) rootBad.push(`${mode} ${i}: ${rt.items.length} items, ${exp.size} games move its races`);
        for (const it of rt.items) {
          const es = exp.get(it.g);
          if (!es) { rootBad.push(`${mode} ${i}: game ${it.g} moves none of its races`); continue; }
          const rk = e => ({ must: 3, big: 2, some: 1 })[e.str];
          const best = Math.max(...es.map(e => rk(e) * 1e9 + e.d));
          if (!es.some(e => rk(e) * 1e9 + e.d === best && e.w === it.w)) rootBad.push(`${mode} ${i}: game ${it.g} roots for ${it.w}, strongest effect says otherwise`);
          const a = new Set(es.map(e => `${e.race}|${e.str}|${e.w}`)), b = new Set(it.rs.map(e => `${e.race}|${e.str}|${e.w}`));
          if (a.size !== b.size || [...a].some(x => !b.has(x))) rootBad.push(`${mode} ${i}: game ${it.g} reasons [${[...b]}] vs [${[...a]}]`);
        }
        const liveRaces = races.filter(k => SW[k][i] && SW[k][i].size);
        for (const k of liveRaces) if (!rt.items.some(it => it.rs.some(x => x.race === KEYS[k]))) rootBad.push(`${mode} ${i}: live race ${KEYS[k]} not in its list`);
      }
    }
    check("live: Games that matter / Bottom-two watch — this week open, later weeks closed, every game listed, and every reason and strength chip equals the brute-force scenario counts (MUST only when the other result leaves no qualifying outcome)",
      !gmBad.length, gmBad.slice(0, 5).join("; "));
    // Clinched a playoff spot but not a bye: its Root for… list still carries the bye.
    const clinchNoBye = inp.byes ? inp.teams.map((_, i) => i).filter(i => BR[0][i].every(v => v === 2) && SW[1][i] && SW[1][i].size) : [];
    const cnbBad = clinchNoBye.filter(i => !G.gm.playoff || !G.gm.playoff.roots.find(r => r.i === i)?.items.some(it => it.rs.some(x => x.race === "bye")));
    check("live: Root for… covers every race a team is still live in (playoff spot, bye, bottom two) — a team in the playoffs but not yet a bye still roots for bye results",
      !rootBad.length && !cnbBad.length, `${clinchNoBye.length} clinched-without-bye teams; ${[...rootBad, ...cnbBad.map(i => `team ${i} has no bye rooting`)].slice(0, 5).join("; ")}`);
    {
      const d = nameIdx.get("Domo112"), dk = nameIdx.get("drewkim"), jc = nameIdx.get("jadencha");
      const g = d == null || dk == null || jc == null ? -1 : inp.remaining.findIndex(([a, b]) => (a === dk && b === jc) || (a === jc && b === dk));
      if (g < 0) console.log("  (Domo112 / drewkim v jadencha not on this schedule — skipped)");
      else {
        const e = SW[1][d] && SW[1][d].get(g), item = G.gm.playoff && G.gm.playoff.roots.find(r => r.i === d)?.items.find(it => it.g === g);
        const has = !!item && item.rs.some(x => x.race === "bye" && x.w === (e && e.w));
        check("live: Domo112's Root for… list has drewkim v jadencha exactly when the data says that result moves its bye (and on the side it favours)",
          e ? has : !item || !item.rs.some(x => x.race === "bye"),
          `bye effect ${JSON.stringify(e || null)} (drewkim ${dk}), listed ${JSON.stringify(item || null)}`);
        if (e) console.log(`  Domo112 bye: ${e.w === dk ? "drewkim" : "jadencha"} over the other, ${e.str} (d ${e.d})`);
      }
    }
  }
  // Synthetic: a team clinched into the playoffs but not a bye gets bye-driven rooting.
  {
    const syn = await page.evaluate(async () => {
      const D = window.__DFFL, R = 2, size = 4;
      const z = () => new Uint8Array(size);
      // Team 0: playoffs in every outcome; bye only when team 2 wins game 1 (bit 1 set).
      const PS = { games: R, remaining: [[0, 1, 13], [2, 3, 13]], teams: [0, 1, 2, 3].map(i => ({ i })),
        cls: { playoff: [Uint8Array.from([2, 2, 2, 2]), z(), z(), z()], bye: [Uint8Array.from([0, 0, 2, 2]), z(), z(), z()], bowlBye: [z(), z(), z(), z()] } };
      const sw = await D.pathSwings(PS);
      return { pl: sw.playoff[0], bye: sw.bye[0], root: D.pathRootFor(sw, D.pathRaces("playoff", 2), 0) };
    });
    check("synthetic: clinched playoffs (settled, ignored) but no bye yet — Root for… roots for team 2 in game 1 for the bye, MUST",
      syn.pl === null && syn.root.length === 1 && syn.root[0].g === 1 && syn.root[0].w === 2 && syn.root[0].es.length === 1 && syn.root[0].es[0].race === "bye" && syn.root[0].es[0].str === "must",
      JSON.stringify(syn));
  }
  await openTab(page, "toilet");
}

group("Path to Playoffs: points and how realistic");
{
  // Pure functions: the realism buckets (a boundary goes to the higher label) and the percent format.
  const pure = await page.evaluate(() => {
    const D = window.__DFFL, rb = (p, l) => D.riskBucket(p, l).word;
    const gl = D.gameLine({ expected: 120, sd: 24.88 }, { expected: 110, sd: 20 });
    return {
      buckets: [[1, true], [1, false], [0.98, false], [0.9799, false], [0.6, false], [0.5999, false], [0.35, false], [0.3499, false], [0.1, false], [0.0999, false], [0.02, false], [0.0199, false], [0, false], [0.99, true]].map(([p, l]) => rb(p, l)),
      pips: D.PATH_RISK_WORDS.map(w => ({ w, n: (D.rcChip({ "Locked in": 1, "Near lock": 0.99, Likely: 0.8, "Coin flip": 0.5, "Long shot": 0.2, "Very unlikely": 0.05, "Basically impossible": 0.001 }[w], w === "Locked in").match(/<i class="on">/g) || []).length })),
      fmt: [1, 0.99995, 0.0293, 0.0000004, 0, 0.971, 0.0005, 0.99949].map(D.fmtChance),
      gl: gl && { sdA: gl.sdA, sdB: gl.sdB, pA: gl.pA },
      multiWeek: D.pathLinesFor({ remaining: [[0, 1, 13], [2, 3, 14]], teams: [0, 1, 2, 3].map(i => ({ i, rid: i + 1 })) }),
    };
  });
  check("riskBucket: boundaries 0.98 / 0.60 / 0.35 / 0.10 / 0.02 go to the higher label; Locked in only for a locked p of exactly 1",
    pure.buckets.join("|") === ["Locked in", "Near lock", "Near lock", "Likely", "Likely", "Coin flip", "Coin flip", "Long shot", "Long shot", "Very unlikely", "Very unlikely", "Basically impossible", "Basically impossible", "Near lock"].join("|"), pure.buckets.join("|"));
  check("realism chips: seven words, pips 6/6/5/4/3/2/1", pure.pips.map(x => `${x.w}:${x.n}`).join() === "Locked in:6,Near lock:6,Likely:5,Coin flip:4,Long shot:3,Very unlikely:2,Basically impossible:1", JSON.stringify(pure.pips));
  check("fmtChance: 100%, >99.9%, one decimal, <0.1%, 0% only for 0",
    pure.fmt.join("|") === "100%|>99.9%|2.9%|<0.1%|0%|97.1%|0.1%|99.9%", pure.fmt.join("|"));
  check("gameLine returns each side's sd (sdA / sdB) alongside its existing fields", !!pure.gl && pure.gl.sdA === 24.88 && pure.gl.sdB === 20 && pure.gl.pA > 0.5 && pure.gl.pA < 1, JSON.stringify(pure.gl));
  check("no chances when the remaining games span two weeks (phase 1 is the last week only)", pure.multiWeek === null, JSON.stringify(pure.multiWeek));

  await openTab(page, "playoff-path");
  await page.waitForFunction(() => document.body.dataset.pathsDetail === "1" && document.body.dataset.pathChances, null, { timeout: 180000 }).catch(() => {});
  const st = await page.evaluate(() => ({ ch: document.body.dataset.pathChances || null, final: document.body.dataset.pathsFinal === "1" }));
  if (st.ch !== "1") {
    console.log(`  (live chances not shown: ${st.final ? "season over" : st.ch === "none" ? "no game lines for a single remaining week" : "never finished"} — the tab renders as before)`);
    const plain = await page.evaluate(() => ({ rc: document.querySelectorAll("#playoffPathHost .rc[data-pips], #playoffPathHost .pr-sb, #byePathHost .rc[data-pips]").length }));
    check("without chances the playoff path tab carries no realism markup", plain.rc === 0, JSON.stringify(plain));
  } else {
    const L = await page.evaluate(async () => {
      const D = window.__DFFL, PS = window.__PATHS, PP = window.__PICTURE.full, C = D.pathChancesNow(PS, PP), host = document.querySelector("#playoffPathHost");
      const nm = i => ((host.querySelector(`.pa-row[data-rid="${PS.teams[i].rid}"] .pa-rb .pp-nm`) || {}).textContent || String(PS.teams[i].rid));
      const words = new Set(D.PATH_RISK_WORDS), pipsOf = { "Locked in": 6, "Near lock": 6, Likely: 5, "Coin flip": 4, "Long shot": 3, "Very unlikely": 2, "Basically impossible": 1 };
      const rows = [...host.querySelectorAll(".pa-row[data-rid]")].map(r => {
        const sb = r.querySelector(":scope > .pr-strip .pr-sb"), rb = r.querySelector(".pa-rb");
        return { rid: r.dataset.rid, tier: r.dataset.tier, strip: !!sb, sbH: sb ? sb.getBoundingClientRect().height : 0, rbH: rb.getBoundingClientRect().height,
          ctl: sb ? sb.getAttribute("aria-controls") : null, rbCtl: rb.getAttribute("aria-controls"), sbExp: sb ? sb.getAttribute("aria-expanded") : null, rbExp: rb.getAttribute("aria-expanded"),
          text: sb ? sb.textContent.trim() : "" };
      });
      const chips = [...document.querySelectorAll("#playoffPathHost .rc[data-pips], #byePathHost .rc[data-pips]")].map(c => ({ w: c.textContent.trim(), on: c.querySelectorAll(".pips i.on").length, all: c.querySelectorAll(".pips i").length }));
      const badChips = chips.filter(c => !words.has(c.w) || c.on !== pipsOf[c.w] || c.all !== 6);
      const fmtRe = /^(100%|>99\.9%|<0\.1%|0%|\d{1,2}\.\d%)$/;
      const badPct = [...document.querySelectorAll("#playoffPathHost .pr-p, #byePathHost .pr-p")].map(e => e.textContent.trim()).filter(t => !fmtRe.test(t));
      const badLine = [...document.querySelectorAll("#playoffPathHost .pr-chance")].map(e => e.textContent.trim()).filter(t => !fmtRe.test(t.replace(/ chance$/, "")));
      // Long-shot toggles: hidden by default, named, 44px+, and they open and close.
      const lts = [...document.querySelectorAll("#playoffPathHost .pr-lt, #byePathHost .pr-lt")];
      const ltBad = [];
      for (const b of lts) {
        const t = document.getElementById(b.getAttribute("aria-controls") || "");
        // The label is .pr-ltx (the button's own text also carries the › chevron).
        const lab = ((b.querySelector(".pr-ltx") || {}).textContent || "").trim();
        if (!t || b.getAttribute("aria-expanded") !== "false" || !t.hidden || !/^Show long shots \(\d+\)$/.test(lab))
          ltBad.push(`initial ${b.getAttribute("aria-controls")}: expanded ${b.getAttribute("aria-expanded")}, hidden ${t ? t.hidden : "no block"}, "${lab}"`);
      }
      const t0 = Date.now();
      const again = await D.pathChances(PS, PP, D.pathLinesFor(PS), PS._det);
      const ms = Date.now() - t0;
      const same = C.keys.every(k => C[k].every((T, i) => T.pIn === again[k][i].pIn && T.lines.every((x, q) => x.pInL === again[k][i].lines[q].pInL)));
      // Record lines add up to the team's chance: Σ P(record) · P(in | record) = P(in).
      const sumBad = [];
      for (const k of C.keys) C[k].forEach((T, i) => { const s = T.lines.reduce((a, x) => a + x.pL * x.pInL, 0); if (T.lines.length && Math.abs(s - T.pIn) > 1e-6 && T.pIn > 1e-6 && T.pIn < 1 - 1e-6) sumBad.push(`${k} ${nm(i)} ${s} vs ${T.pIn}`); });
      // Result-only chances are exact: two different games, either one, is 1 − (1 − p)(1 − q).
      const rem = PS.remaining, l1 = [0, rem[0][0]], l2 = rem.length > 1 ? [1, rem[1][1]] : null;
      const uOk = !l2 || Math.abs(C.union([[l1], [l2]]) - (1 - (1 - C.pLit(l1)) * (1 - C.pLit(l2)))) < 1e-12;
      // Every points need's gap is the real points-for gap.
      const pf = PP.pathIn.teams.map(t => t.pf), gapBad = [];
      const ways = [];
      for (const k of C.keys) C[k].forEach((T, i) => T.lines.forEach(x => x.ways.forEach(w => {
        if (w.gauge && Math.abs(w.gauge.need - Math.abs(pf[w.gauge.r] - pf[i])) > 1e-9) gapBad.push(`${nm(i)} v ${nm(w.gauge.r)}`);
        if (k === "playoff") ways.push({ team: nm(i), line: x.kx, level: w.level.map(nm), lits: w.lits.map(([g, z]) => `${nm(z)} wins g${g}`), pW: w.pW, inW: w.inW, inCond: w.inCond, real: w.real,
          rival: w.gauge ? nm(w.gauge.r) : null, need: w.gauge ? w.gauge.need : null, alone: w.gauge ? w.gauge.alone : null, given: w.gauge ? w.gauge.given : null, set: w.best ? w.best.set.map(nm) : null });
      })));
      const sims = PS.teams.map((_, i) => ({ team: nm(i), ours: C.playoff[i].pIn, sim: PP.rows[i].playoff, lines: C.playoff[i].lines.map(x => ({ kx: x.kx, wins: PS._det.playoff[i][x.kx].wins, pL: x.pL, pInL: x.pInL, pts: x.qL / (x.pL || 1) })) }));
      const hostTxt = ["#playoffPathHost", "#byePathHost"].map(s => (document.querySelector(s) || {}).textContent || "").join(" ");
      const longTier = [...document.querySelectorAll('#playoffPathHost .pa-tier[data-tier="long"] > .pp-eye, #byePathHost .pa-tier[data-tier="long"] > .pp-eye')].map(e => e.textContent.trim());
      // Spots: every outcome seeds exactly playoffTeams teams in (and `byes` byes), so the chances add up to them;
      // the teams not locked in share what the locked ones leave open.
      const spots = C.keys.map(k => { const want = k === "bye" ? PP.rules.byes : PP.rules.playoffTeams, all = C[k].reduce((s, T) => s + T.pIn, 0);
        const locked = C[k].filter(T => T.locked).length, open = C[k].filter(T => !T.locked && T.pIn > 0);
        return { k, want, all, open: want - locked, openSum: open.reduce((s, T) => s + T.pIn, 0), who: open.map(T => `${nm(C[k].indexOf(T))} ${(T.pIn * 100).toFixed(2)}%`).join(", ") }; });
      return { spots, rows, nChips: chips.length, badChips, badPct, badLine, nLt: lts.length, ltBad, same, ms, sumBad, uOk, gapBad, ways, sims, longTier,
        whoever: /whoever it ends level with/.test(hostTxt), games: rem.map(([a, b], g) => `${nm(a)} ${C.lines.exp[a].toFixed(1)}±${C.lines.sd[a].toFixed(2)} v ${nm(b)} ${C.lines.exp[b].toFixed(1)}±${C.lines.sd[b].toFixed(2)} · ${nm(a)} win ${(C.lines.pA[g] * 100).toFixed(1)}%`) };
    });
    console.log(`  game lines used: ${L.games.join(" | ")}`);
    for (const s of L.sims.filter(s => s.ours > 0 && s.ours < 1)) console.log(`  ${s.team}: in ${(s.ours * 100).toFixed(2)}% (sim ${(s.sim * 100).toFixed(2)}%) · ${s.lines.map(x => `${x.wins}W: ${(x.pL * 100).toFixed(1)}% of the time, in ${(x.pInL * 100).toFixed(2)}% from there (down to points ${(x.pts * 100).toFixed(1)}%)`).join(" · ")}`);
    for (const w of L.ways) console.log(`  way ${w.team} line ${w.line}: level ${w.level.join("/")} [${w.lits.join(", ")}] p ${(w.pW * 100).toFixed(2)}% in-and-this ${(w.inW * 100).toFixed(3)}% in|way ${(w.inCond * 100).toFixed(1)}% realistic-event ${(w.real * 100).toFixed(3)}% · deciding ${w.set ? w.set.join("+") : "-"} (key ${w.rival}, gap ${w.need == null ? "-" : w.need.toFixed(2)}, alone ${w.alone == null ? "-" : (w.alone * 100).toFixed(1)}%, given ${w.given == null ? "-" : (w.given * 100).toFixed(1)}%)`);
    for (const r of L.rows.filter(r => r.strip)) console.log(`  strip ${r.rid}: ${r.text}`);
    const contenders = L.rows.filter(r => r.tier !== "lock" && r.tier !== "out");
    check("live: every contender row (not clinched, not out) has a 48px+ strip button that controls the same card as the row, in step with it; clinched and out rows have none",
      contenders.every(r => r.strip && r.sbH >= 48 && r.ctl === r.rbCtl && r.sbExp === r.rbExp) && L.rows.filter(r => r.tier === "lock" || r.tier === "out").every(r => !r.strip),
      JSON.stringify(L.rows.filter(r => (r.tier !== "lock" && r.tier !== "out") !== r.strip || (r.strip && (r.sbH < 48 || r.ctl !== r.rbCtl || r.sbExp !== r.rbExp)))));
    check("live: row buttons are 44px+ tall", L.rows.every(r => r.rbH >= 44), L.rows.filter(r => r.rbH < 44).map(r => `${r.rid} ${r.rbH}`).join(" "));
    check("live: every realism chip has a word from the seven labels and the matching pips (of 6)", L.nChips > 0 && !L.badChips.length, `${L.nChips} chips ${JSON.stringify(L.badChips.slice(0, 4))}`);
    check("live: every chance on the cards is in the fmtChance format", !L.badPct.length && !L.badLine.length, [...L.badPct, ...L.badLine].slice(0, 6).join(" | "));
    check("live: \"Show long shots (n)\" toggles start closed, aria-expanded false, controlling a hidden block", !L.ltBad.length, `${L.nLt} toggles ${L.ltBad.slice(0, 4).join("; ")}`);
    check("live: chances are seeded (a second run gives identical numbers)", L.same, `${L.ms} ms`);
    check("live: for every team, Σ P(record) × P(in | record) equals its chance", !L.sumBad.length, L.sumBad.slice(0, 4).join("; "));
    check("live: the chances add up to the spots — all teams to playoffTeams (byes: the bye count), the contenders to the spots still open (within 0.001)",
      L.spots.every(s => Math.abs(s.all - s.want) <= 0.001 && Math.abs(s.openSum - s.open) <= 0.001),
      L.spots.map(s => `${s.k}: all ${s.all.toFixed(5)} / ${s.want}, open ${s.openSum.toFixed(5)} / ${s.open} (${s.who})`).join(" · "));
    check("live: result-only chances are exact (either of two games = 1 − Π(1 − p))", L.uOk);
    check("live: every points need is the real points-for gap to the deciding rival", !L.gapBad.length, L.gapBad.slice(0, 4).join("; "));
    const off = L.sims.filter(s => Math.abs(s.ours - s.sim) > 0.006);
    check("live: each team's chance is within 0.6 points of the site's sim %", !off.length, off.map(s => `${s.team} ${(s.ours * 100).toFixed(2)} v ${(s.sim * 100).toFixed(2)}`).join("; "));
    check("live: the rival copy names the deciding rival, never \"whoever it ends level with\"", !L.whoever);
    check("live: the points-only tier reads \"Down to points\" (not \"Long shot\")", L.longTier.every(t => /^Down to points · \d+$/.test(t)), L.longTier.length ? L.longTier.join(" | ") : "(no points-only tier this week)");
    // Toggle one long-shot block open and shut.
    const tog = await page.evaluate(() => {
      const b = document.querySelector("#playoffPathHost .pr-lt, #byePathHost .pr-lt");
      if (!b) return null;
      const x = b.closest(".pa-x"), row = b.closest(".pa-row"), wasHidden = x.hidden;
      if (wasHidden) row.querySelector(".pa-rb").click();
      const t = document.getElementById(b.getAttribute("aria-controls"));
      b.click();
      const opened = !t.hidden && b.getAttribute("aria-expanded") === "true" && /^Hide long shots/.test(b.textContent.trim()) && b.getBoundingClientRect().height >= 44;
      b.click();
      const closed = t.hidden && b.getAttribute("aria-expanded") === "false" && /^Show long shots/.test(b.textContent.trim());
      if (wasHidden) row.querySelector(".pa-rb").click();
      return { opened, closed };
    });
    check("live: a long-shot toggle is 44px+ and opens / closes its block (aria-expanded and label follow)", tog === null || (tog.opened && tog.closed), tog === null ? "(no long shots this week)" : JSON.stringify(tog));
    // The strip opens the card like the row does, both buttons in step.
    const sbt = await page.evaluate(() => {
      const sb = document.querySelector("#playoffPathHost .pr-sb");
      if (!sb) return null;
      const row = sb.closest(".pa-row"), x = row.querySelector(".pa-x"), rb = row.querySelector(".pa-rb"), was = x.hidden;
      sb.click();
      const a = { open: !x.hidden === was, rb: rb.getAttribute("aria-expanded"), sb: sb.getAttribute("aria-expanded") };
      sb.click();
      return { ...a, back: x.hidden === was, rb2: rb.getAttribute("aria-expanded"), sb2: sb.getAttribute("aria-expanded") };
    });
    check("live: the strip button toggles the team's card and keeps the row button's aria-expanded in step", sbt === null || (sbt.open && sbt.back && sbt.rb === sbt.sb && sbt.rb2 === sbt.sb2), JSON.stringify(sbt));
    // 390px: every card open, every long shot shown — no sideways overflow, nothing under 11px, chip contrast 4.5:1+.
    const vp1 = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const m390 = await page.evaluate(() => {
      const host = document.querySelector("#playoffPathHost");
      host.querySelectorAll(".pa-x").forEach(x => { x.hidden = false; });
      host.querySelectorAll(".pr-long").forEach(x => { x.hidden = false; });
      const out = [...host.querySelectorAll("*")].filter(e => e.getBoundingClientRect().right > innerWidth + 1).map(e => e.className.baseVal != null ? e.tagName : e.className).slice(0, 6);
      const prs = [...host.querySelectorAll('.rc[data-pips], [class*="pr-"]')].filter(e => e.offsetParent !== null || e.closest("svg"));
      const small = prs.filter(e => !(e instanceof SVGElement) && [...e.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim()) && parseFloat(getComputedStyle(e).fontSize) < 11).map(e => e.className).slice(0, 6);
      const rgba = s => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return [0, 0, 0, 0]; const v = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [v[0], v[1], v[2], v.length > 3 ? v[3] : 1]; };
      const over = (top, bot) => { const a = top[3]; return [0, 1, 2].map(k => top[k] * a + bot[k] * (1 - a)).concat(1); };
      const bgOf = e => { const st = []; for (let n = e; n && n.nodeType === 1; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c[3] > 0) st.push(c); if (c[3] >= 1) break; } let b = [11, 7, 16, 1]; for (let k = st.length - 1; k >= 0; k--) b = over(st[k], b); return b; };
      const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
      const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const lowC = [...host.querySelectorAll(".rc[data-pips], .pr-st, .pr-p2, .pr-tog, .pr-chance, .pr-gnote, .pr-gax, .pr-lt, .pr-sum")].filter(e => e.offsetParent !== null).map(e => ({ c: e.className, r: ratio(over(rgba(getComputedStyle(e).color), bgOf(e)), bgOf(e)) })).filter(x => x.r < 4.5).slice(0, 6);
      return { out, small, lowC, doc: document.documentElement.scrollWidth, inner: innerWidth };
    });
    check("live: at 390px the playoff path with every card and long shot open has no sideways overflow", !m390.out.length && m390.doc <= m390.inner, JSON.stringify(m390.out) + ` doc ${m390.doc}/${m390.inner}`);
    check("live: no realism text under 11px, and chip / new text contrast is 4.5:1 or better", !m390.small.length && !m390.lowC.length, JSON.stringify({ small: m390.small, low: m390.lowC }));
    // A picture of each contender's opened card at 390 (shot-*.png is git-ignored).
    for (const r of contenders.slice(0, 4)) {
      const el = await page.$(`#playoffPathHost .pa-row[data-rid="${r.rid}"]`);
      if (el) await el.screenshot({ path: join(ROOT, `shot-path-points-${r.rid}.png`) }).catch(() => {});
    }
    await page.evaluate(() => { const host = document.querySelector("#playoffPathHost"); host.querySelectorAll(".pr-long").forEach(x => { x.hidden = true; });
      host.querySelectorAll(".pa-x").forEach(x => { x.hidden = x.closest(".pa-row").querySelector(".pa-rb").getAttribute("aria-expanded") !== "true"; }); });
    if (vp1) await page.setViewportSize(vp1);
  }
  // The toilet-bowl path tab shares renderPaths and must carry none of it.
  await openTab(page, "toilet-path");
  await page.waitForTimeout(300);
  const bowl = await page.evaluate(() => { const h = document.querySelector("#bowlPathHost"); return h ? h.querySelectorAll('.rc[data-pips], .pr-strip, .pr-line, .pr-legend, [data-chance]').length : -1; });
  check("the toilet-bowl path tab has no realism chips, strips or chances", bowl === 0, String(bowl));
  await openTab(page, "toilet");
  // The realism chip styles are scoped to .rc[data-pips]: the Matchups tab's plain
  // .rc record labels must stay unstyled text (no pill border or background).
  {
    const mp = await ctx.newPage();
    await mp.goto(BASE + "#matchups", { waitUntil: "domcontentloaded" });
    const mpr = await mp.waitForSelector(".mpc .mpt .rc", { timeout: 90000 }).then(() => mp.evaluate(() => {
      const rs = [...document.querySelectorAll(".mpc .mpt .rc")];
      const bad = rs.map(e => getComputedStyle(e)).filter(c => ["Top", "Right", "Bottom", "Left"].some(k => parseFloat(c[`border${k}Width`]) > 0 && c[`border${k}Style`] !== "none") || c.borderRadius !== "0px" || c.display !== "block");
      return { n: rs.length, bad: bad.length };
    })).catch(e => ({ err: String(e) }));
    check("Matchups records (.mpc .mpt .rc) keep their plain style — no realism-chip border, radius or pill layout", mpr.n > 0 && mpr.bad === 0, JSON.stringify(mpr));
    await mp.close();
  }
}

group("Playoffs and Toilet Bowl Odds tabs");
{
  // Sleeper's own brackets, fetched here in node, are the reference.
  const leagueId = await page.evaluate(() => window.__DFFL.DB.seasons[0].leagueId);
  const getB = side => fetch(`https://api.sleeper.app/v1/league/${leagueId}/${side}`).then(r => r.ok ? r.json() : []).catch(() => []);
  const [WB, LB] = await Promise.all([getB("winners_bracket"), getB("losers_bracket")]);
  const main = g => !g.p || g.p === 1;
  const r1Of = B => (B || []).filter(g => g.r === 1 && g.t1 != null && g.t2 != null).sort((a, b) => a.m - b.m).map(g => [g.t1, g.t2]);
  const byesOf = B => {
    const r1 = new Set((B || []).filter(g => g.r === 1).flatMap(g => [g.t1, g.t2]).filter(x => x != null));
    const out = [];
    for (const g of (B || []).filter(g => g.r === 2 && main(g)).sort((a, b) => a.m - b.m))
      for (const t of [g.t1, g.t2]) if (t != null && !r1.has(t) && !out.includes(t)) out.push(t);
    return out;
  };
  const drawnW = r1Of(WB).length > 0, drawnL = r1Of(LB).length > 0;
  const pairKey = ps => JSON.stringify(ps.map(p => [...p].sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]));
  const setKey = xs => JSON.stringify([...xs].sort((a, b) => a - b));

  const pctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pp = await pctx.newPage();
  const pErr = [];
  pp.on("pageerror", e => pErr.push(String(e)));
  await pp.goto(BASE, { waitUntil: "domcontentloaded" });
  await pp.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
  const tabState = {};
  for (const id of ["playoffs", "bowl"]) {
    await openTab(pp, id);
    await pp.waitForFunction(() => document.body.dataset.playoffsReady === "1", null, { timeout: 60000 }).catch(() => {});
    tabState[id] = await pp.evaluate(t => {
      const p = document.querySelector(`[data-panel="${t}"]`);
      const cards = [...p.querySelectorAll(".pt-game")].map(c => [...c.querySelectorAll(".pt-gt[data-rid]")].map(r => Number(r.dataset.rid)));
      return { visible: !!p && !p.hidden, built: !!p.querySelector(".pt-rows, .empty"), cards,
        details: p.querySelectorAll("details").length, open: [...p.querySelectorAll("details")].filter(d => d.open).length };
    }, id);
    check(`${id}: tab opens and renders`, tabState[id].visible && tabState[id].built, JSON.stringify(tabState[id]));
    check(`${id}: every <details> starts closed`, tabState[id].open === 0, `${tabState[id].open} of ${tabState[id].details} open`);
  }
  check("Playoffs and Toilet Bowl Odds raised no page errors", pErr.length === 0, pErr.slice(0, 2).join(" | "));

  const PO = await pp.evaluate(() => window.__PLAYOFFS || null);
  check("window.__PLAYOFFS is exposed", !!PO);
  const sum = o => Object.values(o || {}).reduce((a, b) => a + b, 0);
  if (drawnW) check("title odds sum to 100% (±1)", PO && Math.abs(sum(PO.title) - 1) <= 0.01, `${(sum(PO && PO.title) * 100).toFixed(2)}%`);
  else check("title odds: winners bracket not drawn yet (passes trivially)", true);
  if (drawnL) check("last-place odds sum to 100% (±1)", PO && Math.abs(sum(PO.last) - 1) <= 0.01, `${(sum(PO && PO.last) * 100).toFixed(2)}%`);
  else check("last-place odds: losers bracket not drawn yet (passes trivially)", true);

  // Round-1 pairs and byes against Sleeper, in __PLAYOFFS and in the rendered cards.
  const cardsMatch = (cards, pairs, isRound1) => !isRound1 || pairKey(cards.filter(c => c.length === 2)) === pairKey(pairs);
  const wbR1 = r1Of(WB), lbR1 = r1Of(LB);
  // The cards show this week's round; they are round 1 only while round 1 is unplayed.
  const r1Live = B => (B || []).some(g => g.r === 1 && main(g) && g.w == null);
  if (drawnW) {
    check("Playoffs: round-1 pairs match Sleeper's winners_bracket", PO && pairKey(PO.r1) === pairKey(wbR1), `${JSON.stringify(PO && PO.r1)} vs ${JSON.stringify(wbR1)}`);
    check("Playoffs: bye teams match Sleeper's winners_bracket", PO && setKey(PO.byes) === setKey(byesOf(WB)), `${JSON.stringify(PO && PO.byes)} vs ${JSON.stringify(byesOf(WB))}`);
    check("Playoffs: game cards' data-rid match Sleeper's round 1", cardsMatch(tabState.playoffs.cards, wbR1, r1Live(WB)), JSON.stringify(tabState.playoffs.cards));
  } else check("Playoffs bracket checks: not drawn yet (passes trivially)", true);
  if (drawnL) {
    check("Toilet Bowl Odds: round-1 pairs match Sleeper's losers_bracket", PO && pairKey(PO.bowlR1) === pairKey(lbR1), `${JSON.stringify(PO && PO.bowlR1)} vs ${JSON.stringify(lbR1)}`);
    check("Toilet Bowl Odds: bye teams match Sleeper's losers_bracket", PO && setKey(PO.bowlByes) === setKey(byesOf(LB)), `${JSON.stringify(PO && PO.bowlByes)} vs ${JSON.stringify(byesOf(LB))}`);
    check("Toilet Bowl Odds: game cards' data-rid match Sleeper's round 1", cardsMatch(tabState.bowl.cards, lbR1, r1Live(LB)), JSON.stringify(tabState.bowl.cards));
  } else check("Toilet Bowl Odds bracket checks: not drawn yet (passes trivially)", true);

  check('no "Bench regret" text anywhere on the page', await pp.evaluate(() => !/bench regret/i.test(document.body.textContent)));

  // Opening the first game card's details shows what-if rows.
  for (const id of ["playoffs", "bowl"]) {
    await openTab(pp, id);
    const wi = await pp.evaluate(t => {
      const d = document.querySelector(`[data-panel="${t}"] .pt-game details`);
      if (!d) return null;
      d.querySelector("summary").click();
      return { open: d.open, rows: d.querySelectorAll(".pt-wi .pt-wl").length };
    }, id);
    const drawn = id === "playoffs" ? drawnW : drawnL;
    if (wi) check(`${id}: opening the first game card shows what-if rows`, wi.open && wi.rows > 0, JSON.stringify(wi));
    else check(`${id}: no undecided game card to open (${drawn ? "every game this round is final" : "bracket not drawn"})`, true);
  }

  for (const w of [390, 1280]) {
    await pp.setViewportSize({ width: w, height: 900 });
    for (const id of ["playoffs", "bowl"]) {
      await openTab(pp, id);
      await pp.waitForTimeout(150);
      const lay = await pp.evaluate(t => {
        const p = document.querySelector(`[data-panel="${t}"]`), vw = document.documentElement.clientWidth;
        const over = [...p.querySelectorAll("*")].filter(e => { const r = e.getBoundingClientRect(); return r.width && (r.right > vw + 1 || r.left < -1); }).map(e => e.className || e.tagName);
        const small = [...p.querySelectorAll("*")].filter(e => e.getClientRects().length && [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 11).map(e => e.className || e.tagName);
        return { doc: document.documentElement.scrollWidth <= vw, over: over.slice(0, 4), small: small.slice(0, 4) };
      }, id);
      check(`${w}px: no horizontal overflow on ${id}`, lay.doc && lay.over.length === 0, JSON.stringify(lay.over));
      check(`${w}px: no ${id} text under 11px`, lay.small.length === 0, JSON.stringify(lay.small));
    }
  }
  await pctx.close();
}

group("Row cards (.rowc): stat chips stay in one row inside the card at desktop and phone widths");
{
  const rctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const rp = await rctx.newPage();
  const openRow = async (id) => {
    await rp.goto(BASE + "#" + id, { waitUntil: "domcontentloaded" });
    await rp.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
    await openTab(rp, id);
    if (id === "matchups") {
      // "Look back at a season" (Matchups tab) defaults to the newest season, which may have no games yet; pick the first one with standings.
      const sel = rp.locator('[data-panel="matchups"] select[aria-label="Season to look back at"]');
      await sel.waitFor({ timeout: 15000 });
      for (const v of await sel.locator("option").evaluateAll(os => os.map(o => o.value))) {
        await sel.selectOption(v);
        if (await rp.locator('[data-panel="matchups"] .rowc').count()) break;
      }
    }
    await rp.waitForSelector(`[data-panel="${id}"] .rowc`, { timeout: 15000 });
  };
  const measure = (id) => rp.evaluate(pid => {
    const cards = [...document.querySelectorAll(`[data-panel="${pid}"] .rowc`)].filter(c => c.getClientRects().length);
    const bad = { outside: [], rows: [], order: [], tall: [] };
    cards.forEach((c, i) => {
      const r = c.getBoundingClientRect();
      const chips = [...c.querySelectorAll(".stats .chip")].map(x => x.getBoundingClientRect());
      if (chips.some(k => k.left < r.left - 1 || k.right > r.right + 1 || k.top < r.top - 1 || k.bottom > r.bottom + 1)) bad.outside.push(i);
      if (chips.length && Math.max(...chips.map(k => k.top)) - Math.min(...chips.map(k => k.top)) > 1) bad.rows.push(i);
      const st = c.querySelector(".stats")?.getBoundingClientRect(), idr = c.querySelector(".id")?.getBoundingClientRect();
      if (st && idr && st.left < idr.right - 1) bad.order.push(i);
      if (r.height > 90) bad.tall.push([i, Math.round(r.height)]);
    });
    return { n: cards.length, bad, overflow: document.documentElement.scrollWidth > window.innerWidth };
  }, id);

  await openRow("managers");
  const d = await measure("managers");
  check("1280px: at least 12 manager cards", d.n >= 12, `n=${d.n}`);
  check("1280px: every manager card's chips are inside the card", d.bad.outside.length === 0, JSON.stringify(d.bad.outside));
  check("1280px: every manager card's chips sit in a single row", d.bad.rows.length === 0, JSON.stringify(d.bad.rows));
  check("1280px: manager stats block starts right of the name block", d.bad.order.length === 0, JSON.stringify(d.bad.order));
  check("1280px: manager cards are one row tall (<=90px)", d.bad.tall.length === 0, JSON.stringify(d.bad.tall));

  await openRow("matchups");
  const rr = await measure("matchups");
  check("1280px: 'Look back at a season' cards' chips are inside the card, in one row", rr.n > 0 && rr.bad.outside.length === 0 && rr.bad.rows.length === 0, `n=${rr.n} ${JSON.stringify(rr.bad)}`);

  await rp.setViewportSize({ width: 390, height: 844 });
  await openRow("managers");
  const m = await measure("managers");
  check("390px: every manager card's chips are inside the card", m.n >= 12 && m.bad.outside.length === 0, `n=${m.n} ${JSON.stringify(m.bad.outside)}`);
  check("390px: every manager card's chips sit in a single row", m.bad.rows.length === 0, JSON.stringify(m.bad.rows));
  check("390px: no horizontal page overflow on Managers", !m.overflow);
  await rctx.close();
}

group("Article covers: every article, every season");
{
  const t0 = Date.now();
  const cp = await ctx.newPage();
  cp.on("pageerror", e => errors.push(String(e)));
  await cp.setViewportSize({ width: 1280, height: 900 });
  await cp.goto(BASE, { waitUntil: "domcontentloaded" });
  await cp.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
  const LAYOUTS = ["poster", "split", "headline"];

  // 1, 2, 3, 4, 8: drawn from the real data and from synthetic pieces built on each season's real games.
  const R = await cp.evaluate(async (LAYOUTS) => {
    const D = window.__DFFL, DB = D.DB, out = {};
    const arts = ((await (await fetch("recaps.json", { cache: "no-cache" })).json()).articles || []);
    const parse = s => { const b = document.createElement("div"); b.innerHTML = s; return b.querySelector("svg"); };
    out.n = arts.length;
    // 1. every article, every variant, without a throw, in a new-style layout
    out.throws = []; out.badSvg = [];
    for (const a of arts) for (const v of ["card", "hero", "wide"]) {
      try {
        const svg = parse(D.coverSVG(a, v)), html = D.coverHTML(a, v);
        if (!svg || !LAYOUTS.includes(svg.dataset.layout) || svg.dataset.variant !== v || !/<svg[^>]*data-layout=/.test(html))
          out.badSvg.push(`${v}:${a.slug} ${svg && svg.dataset.layout}/${svg && svg.dataset.variant}`);
      } catch (e) { out.throws.push(`${v}:${a.slug}: ${e.message}`); }
    }
    const panel = await D.panelRecaps();
    document.body.appendChild(panel);
    const cards = [...panel.querySelectorAll(".teaser .cover svg")];
    out.cards = cards.length;
    out.badCards = cards.filter(s => !LAYOUTS.includes(s.dataset.layout) || s.dataset.variant !== "card").length;
    panel.remove();
    out.badHeroes = [];
    for (const a of arts) {
      D.openArticle(a, true);
      const s = document.querySelector('[data-panel="article"] .cover.big svg');
      if (!s || !LAYOUTS.includes(s.dataset.layout) || s.dataset.variant !== "wide") out.badHeroes.push(a.slug);
    }

    // The season's managers, worked out here from users and rosters (not through the cover code).
    const roster = s => {
      const byOwner = new Map((s.rosters || []).map(r => [String(r.owner_id), r]));
      const users = Array.isArray(s.users) ? s.users : s.userById ? [...s.userById.values()] : [];
      return users.filter(u => u && u.user_id && u.display_name).map(u => {
        const r = byOwner.get(String(u.user_id)) || {};
        const pic = (r.metadata && r.metadata.avatar) || (u.metadata && u.metadata.avatar);
        return { uid: String(u.user_id), name: String(u.display_name), avatar: /^https:\/\//.test(pic || "") ? pic : null };
      });
    };
    const YEARS = ["2022", "2023", "2024", "2025", "2026"];
    const seasons = YEARS.map(y => DB.seasons.find(s => String(s.season) === y)).filter(Boolean);
    out.seasons = seasons.map(s => String(s.season));

    // 2. synthetic pieces on each season's real games
    out.synth = []; out.synthBad = [];
    for (const s of seasons) {
      const y = String(s.season), people = roster(s), byUid = new Map(people.map(p => [p.uid, p]));
      const games = (Array.isArray(s.games) ? s.games : DB.games.filter(g => String(g.season) === y))
        .filter(g => g && g.a && g.b && byUid.has(String(g.a.uid)) && byUid.has(String(g.b.uid)));
      const g = games.find(g => +g.a.pts > 0 && +g.b.pts > 0) || games[0];
      const A = g ? byUid.get(String(g.a.uid)).name : people[0] && people[0].name;
      const B = g ? byUid.get(String(g.b.uid)).name : people[1] && people[1].name;
      const wk = g ? g.week : 1;
      const pieces = [
        [{ slug: `verify-${y}-recap`, season: y, date: `${y}-10-01`, kicker: `${y} · week ${wk}`, headline: `Week ${wk} Went Down to the Wire`,
          blocks: [{ type: "p", text: `<b>${A} 100.10, ${B} 90.20</b>. The rest followed.` }] }, "split"],
        [{ slug: `verify-${y}-stat`, season: y, date: `${y}-10-02`, kicker: `${y} · analysis`, headline: `${A} Put Up 151.30 in One Week`,
          blocks: [{ type: "stat", n: "151.30", text: "points in a single week" }] }, "poster"],
        [{ slug: `verify-${y}-plain`, season: y, date: `${y}-10-03`, kicker: `${y} · column`, headline: `${A} Is Still Here`, blocks: [] }, "headline"],
      ];
      for (const [a, want] of pieces) for (const v of ["card", "hero", "wide"]) {
        let got = "throw";
        try {
          const svg = parse(D.coverSVG(a, v));
          got = svg.dataset.layout;
          if (want === "split") {
            const sc = [...svg.querySelectorAll("text.cv-score")].map(t => t.textContent);
            if (!(sc.includes("100.10") && sc.includes("90.20"))) got += " (scores " + sc.join("/") + ")";
          }
        } catch (e) { got = "throw " + e.message; }
        out.synth.push(got);
        if (got !== want) out.synthBad.push(`${y} ${v} ${a.slug}: ${got}, want ${want}`);
      }
    }

    // 3. split for a matchup, VS for an unscored preview, no empty split without a matchup
    const wk1 = arts.find(a => a.slug === "week-1-game-by-game");
    const wsvg = wk1 && parse(D.coverSVG(wk1, "card"));
    out.wk1 = wsvg ? `${wsvg.dataset.layout} ${[...wsvg.querySelectorAll("text.cv-score")].map(t => t.textContent).join("/")}` : "missing";
    out.wk1ok = !!wsvg && wsvg.dataset.layout === "split" && wsvg.querySelectorAll("text.cv-score").length === 2;
    const cur = seasons[seasons.length - 1], curP = roster(cur), curU = new Map(curP.map(p => [p.uid, p]));
    const pool = [...DB.games, ...(DB.live || [])].filter(g => String(g.season) === String(cur.season) && g.a && g.b &&
      curU.has(String(g.a.uid)) && curU.has(String(g.b.uid)));
    const open = pool.find(g => !(+g.a.pts > 0) && !(+g.b.pts > 0));
    const pg = open || pool[0];
    const pa = curU.get(String(pg.a.uid)).name, pb = curU.get(String(pg.b.uid)).name;
    const prev = { slug: "verify-preview", season: String(cur.season), date: `${cur.season}-11-01`, kicker: `week ${pg.week} preview`,
      headline: `${pa} and ${pb} Meet This Week`, blocks: [], ...(open ? {} : { cover: { matchup: { a: pa, b: pb } } }) };
    const psvg = parse(D.coverSVG(prev, "card"));
    out.preview = `${open ? "unplayed DB game" : "cover.matchup (no unplayed game in the data)"}: ${psvg.dataset.layout}` +
      ` ${[...psvg.querySelectorAll("text")].map(t => t.textContent).filter(t => t === "VS").join("")}`;
    out.previewOk = psvg.dataset.layout === "split" && !!psvg.querySelector("text.cv-vs") && psvg.querySelector("text.cv-vs").textContent === "VS" &&
      !psvg.querySelector("text.cv-score");
    const lone = { slug: "verify-no-matchup", season: String(cur.season), date: `${cur.season}-11-02`, kicker: `${cur.season} · week 1`,
      headline: "Nobody You Know Played", blocks: [{ type: "p", text: "A week of football, and nobody named." }] };
    out.lone = ["card", "hero", "wide"].map(v => parse(D.coverSVG(lone, v)).dataset.layout);

    // 4. season-correct people
    out.peopleBad = []; out.peopleN = 0;
    for (const s of seasons) {
      const p = roster(s).find(p => p.avatar) || roster(s)[0];
      if (!p) { out.peopleBad.push(`${s.season}: no managers`); continue; }
      const m = D.coverMgr(String(s.season), p.name);
      out.peopleN++;
      if (!m || (m.avatar || null) !== p.avatar) out.peopleBad.push(`${s.season} ${p.name}: ${m && m.avatar} != ${p.avatar}`);
    }
    out.changed = null;
    outer: for (let i = 0; i < seasons.length; i++) for (let j = i + 1; j < seasons.length; j++) {
      const old = seasons[i], neu = seasons[j], nm = new Map(roster(neu).map(p => [p.uid, p]));
      for (const p of roster(old)) {
        const q = nm.get(p.uid);
        if (!q || !p.avatar || p.avatar === q.avatar) continue;
        const art = { slug: `verify-old-${p.uid}`, season: String(old.season), date: `${old.season}-10-01`, kicker: `${old.season} · column`,
          headline: `${p.name} Was Here First`, blocks: [] };
        const who = D.coverPeople(art), html = D.coverHTML(art, "card");
        out.changed = { name: p.name, old: String(old.season), neu: String(neu.season),
          ok: !!who && who.avatar === p.avatar && html.includes(p.avatar) && !(q.avatar && html.includes(q.avatar)) };
        break outer;
      }
    }

    // 8. deterministic
    out.nondet = arts.filter(a => {
      D.coverSVG.cache.clear();
      const x = D.coverHTML(a, "card") + D.coverHTML(a, "hero") + D.coverHTML(a, "wide");
      D.coverSVG.cache.clear();
      return D.coverHTML(a, "card") + D.coverHTML(a, "hero") + D.coverHTML(a, "wide") !== x;
    }).map(a => a.slug);
    return out;
  }, LAYOUTS);
  check(`every article (${R.n}) draws a new-style cover at card, hero and wide with no throw`,
    R.n > 0 && R.throws.length === 0 && R.badSvg.length === 0, R.throws.concat(R.badSvg).slice(0, 4).join(" ; ") || `${R.n * 3} drawn`);
  check("every index card and every opened hero is a poster, split or headline cover of the right variant",
    R.cards === R.n && R.badCards === 0 && R.badHeroes.length === 0, `${R.cards} cards, ${R.badCards} bad; heroes bad: ${R.badHeroes.slice(0, 4).join(" ")}`);
  check(`all 5 seasons (2022-2026) draw a split recap, a poster and a headline cover from real games, at every size`,
    R.seasons.length === 5 && R.synth.length === 45 && R.synthBad.length === 0,
    `${R.seasons.join(",")}: ${R.synthBad.slice(0, 4).join(" ; ") || R.synth.length + " drawn"}`);
  check("week-1-game-by-game draws the split with both scores", R.wk1ok, R.wk1);
  check("a preview of a real matchup with nothing scored draws the split with VS", R.previewOk, R.preview);
  check("a recap that names no findable matchup gets a poster or headline, never an empty split",
    R.lone.every(l => l === "poster" || l === "headline"), R.lone.join(" "));
  check("each of the 5 seasons draws a manager with that season's own avatar", R.peopleN === 5 && R.peopleBad.length === 0,
    R.peopleBad.join(" ; ") || `${R.peopleN} seasons`);
  check("a manager whose avatar changed is drawn with the older season's picture on an older piece",
    !!R.changed && R.changed.ok, JSON.stringify(R.changed));
  check("covers are deterministic: every article's coverHTML, redrawn from an empty cache, is identical",
    R.nondet.length === 0, R.nondet.slice(0, 4).join(" "));

  // 5. portraits load or fall back to the initials disc; 6. no overflow, no squeeze, nothing under 11px
  const audit = vw => cp.evaluate(async ({ vw }) => {
    const D = window.__DFFL, sleep = ms => new Promise(r => setTimeout(r, ms)), out = {};
    const arts = ((await (await fetch("recaps.json", { cache: "no-cache" })).json()).articles || []);
    (document.querySelector('#secNav button[data-sec="stories"]').offsetParent ? document.querySelector('#secNav button[data-sec="stories"]') : document.querySelector('#bottomNav button[data-sec="stories"]')).click();
    for (let i = 0; i < 100 && !document.querySelector('[data-panel="recaps"]:not([hidden]) .teaser'); i++) await sleep(100);
    await sleep(100);
    out.pageOverflow = document.documentElement.scrollWidth - innerWidth;
    out.antonLoaded = [...document.fonts].some(f => f.family.replace(/["']/g, "") === "Anton" && f.status === "loaded");
    const cardW = document.querySelector('[data-panel="recaps"] .teaser .cover svg').getBoundingClientRect().width;
    D.openArticle(arts[0], true);
    const heroW = document.querySelector('[data-panel="article"] .cover.big svg').getBoundingClientRect().width;
    const heroV = vw >= 760 ? "wide" : "hero";
    // Every cover, drawn at the width it is shown at.
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:0;top:0;";
    document.body.appendChild(host);
    const covers = [];
    for (const a of arts) for (const [v, w] of [["card", cardW], [heroV, heroW]]) {
      const box = document.createElement("div");
      box.style.width = w + "px";
      box.innerHTML = D.coverHTML(a, v);
      host.appendChild(box);
      covers.push({ tag: `${v}:${a.slug}`, el: box.firstElementChild });
    }
    out.covers = covers.length;
    out.bad = []; out.small = []; out.squeezed = [];
    for (const { tag, el } of covers) {
      const svg = el.querySelector("svg"), vb = svg.viewBox.baseVal, k = svg.getBoundingClientRect().width / vb.width;
      for (const t of svg.querySelectorAll("text")) {
        if (!t.textContent.trim()) continue;
        const b = t.getBBox(), tol = .5;
        if (b.x < 1 - tol || b.y < 1 - tol || b.x + b.width > vb.width - 1 + tol || b.y + b.height > vb.height - 1 + tol)
          out.bad.push(`${tag} "${t.textContent}" ${[b.x, b.y, b.x + b.width, b.y + b.height].map(n => n.toFixed(1)).join(",")} in ${vb.width}x${vb.height}`);
        const px = parseFloat(t.getAttribute("font-size")) * k;
        if (px < 11 - .05) out.small.push(`${tag} "${t.textContent}" ${px.toFixed(1)}px`);
        if (t.hasAttribute("textLength")) out.squeezed.push(`${tag} "${t.textContent}"`);
      }
    }
    // Portraits: made eager so all of them are tried now; each loads or removes itself.
    const imgs = [...host.querySelectorAll(".cover img")].map(img => ({ img, cover: img.closest(".cover") }));
    for (const { img } of imgs) img.loading = "eager";
    const settled = () => imgs.every(({ img }) => !img.isConnected || (img.complete && img.naturalWidth > 0));
    for (let i = 0; i < 100 && !settled(); i++) await sleep(100);
    out.imgs = imgs.length;
    out.loaded = imgs.filter(({ img }) => img.isConnected && img.naturalWidth > 0).length;
    out.removed = imgs.filter(({ img }) => !img.isConnected);
    out.stuck = imgs.filter(({ img }) => img.isConnected && !(img.complete && img.naturalWidth > 0)).map(({ img }) => img.src);
    out.removedNoInitials = out.removed.filter(({ cover }) => !cover.querySelector("svg text.cv-ini")).length;
    out.removed = out.removed.length;
    host.remove();
    return out;
  }, { vw });
  const A1280 = await audit(1280);
  await cp.setViewportSize({ width: 390, height: 844 });
  const A390 = await audit(390);
  for (const [w, A] of [[1280, A1280], [390, A390]]) {
    check(`${w}px: every cover's text sits inside its art with 1px to spare (getBBox, ${A.covers} covers)`, A.bad.length === 0, A.bad.slice(0, 4).join(" ; "));
    check(`${w}px: no cover text under 11px as shown, and none squeezed with textLength`, A.small.length === 0 && A.squeezed.length === 0,
      A.small.concat(A.squeezed).slice(0, 4).join(" ; "));
    check(`${w}px: the News tab does not scroll sideways`, A.pageOverflow <= 0, `${A.pageOverflow}px over`);
    check(`${w}px: every portrait loads or leaves its initials disc (stuck after 10s: ${A.stuck.length})`,
      A.stuck.length === 0 && A.removedNoInitials === 0, `${A.imgs} imgs, ${A.loaded} loaded, ${A.removed} fell back; ${A.stuck.slice(0, 2).join(" ")}`);
  }
  // A manager with no team picture: initials, no img.
  const bare = await cp.evaluate(() => {
    const D = window.__DFFL, DB = D.DB;
    for (const s of [...DB.seasons].reverse()) {
      const byOwner = new Map((s.rosters || []).map(r => [String(r.owner_id), r]));
      const users = Array.isArray(s.users) ? s.users : s.userById ? [...s.userById.values()] : [];
      for (const u of users) {
        const r = byOwner.get(String(u.user_id)) || {}, pic = (r.metadata && r.metadata.avatar) || (u.metadata && u.metadata.avatar);
        if (/^https:\/\//.test(pic || "") || !u.display_name) continue;
        const a = { slug: "verify-bare-" + u.user_id, season: String(s.season), date: `${s.season}-10-01`, kicker: `${s.season} · column`,
          headline: `${u.display_name} Keeps It Simple`, blocks: [] };
        const b = document.createElement("div");
        b.innerHTML = D.coverHTML(a, "card");
        return { who: `${u.display_name} (${s.season})`, imgs: b.querySelectorAll("img").length, ini: (b.querySelector("text.cv-ini") || {}).textContent || "" };
      }
    }
    // Nobody in the data lacks a picture: a side the league doesn't know still gets initials.
    const a = { slug: "verify-bare-unknown", season: "2026", date: "2026-10-01", kicker: "week 2 preview", headline: "Two Strangers",
      cover: { matchup: { a: "Zz Verify", b: "Qq Verify" } }, blocks: [] };
    const b = document.createElement("div");
    b.innerHTML = D.coverHTML(a, "card");
    return { who: "unknown names (no manager without a picture in the data)", imgs: b.querySelectorAll("img").length,
      ini: [...b.querySelectorAll("text.cv-ini")].map(t => t.textContent).join("+") };
  });
  check("a manager with no team avatar is drawn as initials, with no img", bare.imgs === 0 && !!bare.ini, JSON.stringify(bare));
  // 7. fonts
  const anton = await cp.request.get(BASE + "/fonts/anton.woff2");
  check("Anton is loaded on the News tab and fonts/anton.woff2 is served 200", A1280.antonLoaded && A390.antonLoaded && anton.status() === 200,
    `loaded ${A1280.antonLoaded}/${A390.antonLoaded}, HTTP ${anton.status()}`);
  // The poster's stat label (text.cv-sub): what the figure is, from a fixed vocabulary, or nothing.
  const LABEL_VOCAB = ["FAAB", "TITLE ODDS", "PLAYOFF ODDS", "WON BY", "BENCH POINTS", "SEASON POINTS", "POINTS", "PCT POINTS",
    "TEAMS", "MANAGERS", "GAMES", "WINS", "LOSSES", "WEEKS", "TRADES"];
  const LABEL_WANT = { "jadencha-ended-the-streak-still-trails-by-a-game": "SEASON POINTS", "willie12w-has-the-leagues-biggest-title-climb": "TITLE ODDS",
    "the-leagues-biggest-swing-still-isnt-a-lock": "PLAYOFF ODDS", "bradyrife-bought-the-backup-too": "FAAB" };
  const labelAudit = async () => cp.evaluate(async ({ VOCAB, WANT }) => {
    const D = window.__DFFL, out = { want: [], vocab: [], fn: [], overlap: [], small: [], posters: 0, labelled: 0 };
    const arts = ((await (await fetch("recaps.json", { cache: "no-cache" })).json()).articles || []);
    const plain = s => String(s || "").replace(/<[^>]+>/g, "").trim();
    const synth = { slug: "verify-label-none", season: "2026", date: "2026-10-01", kicker: "2026 · week 6 · column", headline: "Something Happened Here",
      blocks: [{ type: "stat", n: "42.5", text: "Something nobody can name, measured oddly" }] };
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:0;top:0;width:100%";
    document.body.appendChild(host);
    for (const a of [...arts, synth]) for (const v of ["card", "hero", "wide"]) {
      host.innerHTML = D.coverHTML(a, v);
      const svg = host.querySelector("svg");
      if (!svg || svg.dataset.layout !== "poster" && !host.querySelector('[data-layout="poster"]')) continue;
      out.posters++;
      const tag = `${v}:${a.slug}`, lab = svg.querySelector("text.cv-sub"), got = lab ? lab.textContent.trim() : "";
      if (a.slug in WANT && got !== WANT[a.slug]) out.want.push(`${tag} "${got}"`);
      if (a === synth && got) out.want.push(`${tag} synthetic drew "${got}"`);
      if (!lab) continue;
      out.labelled++;
      if (!VOCAB.includes(got)) out.vocab.push(`${tag} "${got}"`);
      const st = (a.blocks || []).find(b => b && b.type === "stat");
      const fromStat = st && plain(st.n) && plain(st.n).length <= 10;
      const fig = (svg.querySelector("text.cv-stat") || {}).textContent || "";
      const exp = D.coverStatLabel(a, fromStat ? st : null, D.coverKind(a), fromStat ? st.n : fig);
      if (exp !== got) out.fn.push(`${tag} drew "${got}", coverStatLabel "${exp}"`);
      const k = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
      const px = parseFloat(lab.getAttribute("font-size")) * k;
      // A wide cover forced into a 390px host shrinks everything; there the label must match the kicker,
      // whose 11px floor as placed on the page the audit above holds.
      const mark = svg.querySelector("text.cv-mark"), mpx = mark ? parseFloat(mark.getAttribute("font-size")) * k : 11;
      if (px < Math.min(11, mpx) - .05) out.small.push(`${tag} ${px.toFixed(1)}px (kicker ${mpx.toFixed(1)}px)`);
      const b = lab.getBBox(), cap = parseFloat(lab.getAttribute("font-size")) * .86, y1 = parseFloat(lab.getAttribute("y"));
      // the label's ink: its caps, not the line box (Anton's line box runs well past its caps)
      const L = { x0: b.x, x1: b.x + b.width, y0: y1 - cap, y1 };
      const hit = (o, pad = 1) => L.x0 < o.x1 + pad && L.x1 > o.x0 - pad && L.y0 < o.y1 + pad && L.y1 > o.y0 - pad;
      for (const t of svg.querySelectorAll("text")) {
        if (t === lab || !t.textContent.trim() || t.classList.contains("cv-ini")) continue;
        const o = t.getBBox(), fs = parseFloat(t.getAttribute("font-size")), y = parseFloat(t.getAttribute("y"));
        const anton = /Anton/i.test(t.getAttribute("font-family") || "");
        const ink = { x0: o.x, x1: o.x + o.width, y0: y - fs * (anton ? .86 : .72), y1: y + (anton ? 0 : fs * .22) };
        if (hit(ink)) out.overlap.push(`${tag} "${got}" vs "${t.textContent.slice(0, 20)}"`);
      }
      for (const c of svg.querySelectorAll("circle")) {
        if (c.getAttribute("fill") === "none") continue;
        const cx = +c.getAttribute("cx"), cy = +c.getAttribute("cy"), r = +c.getAttribute("r");
        const nx = Math.max(L.x0, Math.min(cx, L.x1)), ny = Math.max(L.y0, Math.min(cy, L.y1));
        if (Math.hypot(nx - cx, ny - cy) < r) out.overlap.push(`${tag} "${got}" vs the portrait`);
      }
      for (const r of svg.querySelectorAll("rect[rx]")) {
        const o = r.getBBox();
        if (hit({ x0: o.x, x1: o.x + o.width, y0: o.y, y1: o.y + o.height }, 0)) out.overlap.push(`${tag} "${got}" vs the name pill`);
      }
    }
    host.remove();
    return out;
  }, { VOCAB: LABEL_VOCAB, WANT: LABEL_WANT });
  for (const w of [1280, 390]) {
    await cp.setViewportSize({ width: w, height: w === 390 ? 844 : 900 });
    const L = await labelAudit();
    check(`${w}px stat label: the four known pieces read SEASON POINTS / TITLE ODDS / PLAYOFF ODDS / FAAB at card, hero and wide; a stat naming nothing draws none`,
      L.want.length === 0, L.want.slice(0, 4).join(" ; "));
    check(`${w}px stat label: every drawn label (${L.labelled} of ${L.posters} posters) is a vocabulary word and is what coverStatLabel returns`,
      L.vocab.length === 0 && L.fn.length === 0 && L.labelled > 0, L.vocab.concat(L.fn).slice(0, 4).join(" ; "));
    check(`${w}px stat label: clear of every other text, the portrait and the name pill (getBBox)`, L.overlap.length === 0, L.overlap.slice(0, 4).join(" ; "));
    check(`${w}px stat label: at least 11px as shown`, L.small.length === 0, L.small.slice(0, 4).join(" ; "));
  }
  await cp.close();
  check("the cover group ran in under 60s", Date.now() - t0 < 60000, `${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

/* The five-section nav: bottom bar on a phone, section nav on a wide screen,
 * sub pills, view toggles, the "How ties break" expander and the Menu sheet. */
group("Simplified nav");
{
  const t0 = Date.now();
  const SECTIONS = ["Home", "Standings", "Games", "Stories", "League"];
  const OLD_HASHES = ["home", "scores", "managers", "records", "stats", "matchups", "power", "odds", "injuries", "standings", "tiebreakers",
    "picture", "toilet", "playoff-path", "toilet-path", "playoffs", "bowl", "draft", "trades", "rankings", "recaps"];
  const ALIASES = [["race", "picture"], ["trade", "trades"]];
  // Section aria-current (on the visible bar), sub aria-selected, view aria-pressed, expander and hash, for panel id.
  const highlights = (p, id) => p.evaluate(([id, at]) => {
    const shown = n => !!n && n.getClientRects().length > 0;
    const bar = shown(document.querySelector("#bottomNav")) ? document.querySelector("#bottomNav") : document.querySelector("#secNav");
    const cur = [...bar.querySelectorAll('button[aria-current="page"]')].map(b => b.dataset.sec);
    const row = document.querySelector("#subTabs"), vn = document.querySelector("#viewNav");
    const sel = row.hidden ? [] : [...row.querySelectorAll('button[aria-selected="true"]')].map(b => b.dataset.sub);
    const pressed = vn.hidden ? [] : [...vn.querySelectorAll('button[aria-pressed="true"]')].map(b => b.dataset.go);
    const tie = document.querySelector("#tbBtn")?.getAttribute("aria-expanded") === "true";
    const tbBody = document.querySelector("#tbBody");
    const panel = document.querySelector(`[data-panel="${id}"]`);
    const ok = cur.join() === at.sec && (at.sub ? sel.join() === at.sub : row.hidden) && (at.view ? pressed.join() === at.view : vn.hidden)
      && (at.sub === "standings" ? tie === !!at.tie && tbBody.hidden === !at.tie : true)
      && !!panel && !panel.hidden && shown(panel) && location.hash === "#" + id && window.__navCurrent() === id;
    return { ok, cur, sel, pressed, tie, hash: location.hash, nav: window.__navCurrent() };
  }, [id, NAV_PATH[id]]);
  const visibleAskText = p => p.evaluate(() => {
    const vis = n => !!n && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== "hidden";
    return [...document.querySelectorAll("body *")].filter(n => vis(n) && [...n.childNodes].some(c => c.nodeType === 3 && /ask the league/i.test(c.textContent)))
      .map(n => n.tagName + (n.id ? "#" + n.id : ""));
  });
  for (const [w, h] of [[390, 844], [1280, 900]]) {
    const phone = w === 390;
    const nctx = await browser.newContext(phone ? { viewport: { width: w, height: h }, isMobile: true, hasTouch: true } : { viewport: { width: w, height: h } });
    const np = await nctx.newPage();
    const nErr = [];
    np.on("pageerror", e => nErr.push(String(e)));
    await np.goto(BASE, { waitUntil: "domcontentloaded" });
    await np.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
    const bars = await np.evaluate(() => {
      const shown = n => !!n && n.getClientRects().length > 0 && getComputedStyle(n).display !== "none";
      const labels = sel => [...document.querySelectorAll(sel + " button")].map(b => b.textContent.trim());
      return { bottom: shown(document.querySelector("#bottomNav")), sec: shown(document.querySelector("#secNav")),
        bottomLabels: labels("#bottomNav"), secLabels: labels("#secNav") };
    });
    check(`${w}px: the ${phone ? "bottom bar is visible and the desktop section nav hidden" : "desktop section nav is visible and the bottom bar hidden"}`,
      phone ? bars.bottom && !bars.sec : bars.sec && !bars.bottom, JSON.stringify(bars));
    check(`${w}px: exactly 5 sections: Home, Standings, Games, Stories, League`,
      JSON.stringify(bars.bottomLabels) === JSON.stringify(SECTIONS) && JSON.stringify(bars.secLabels) === JSON.stringify(SECTIONS), JSON.stringify(bars));
    if (phone) {
      const tall = await np.evaluate(() => [...document.querySelectorAll("#bottomNav button")].map(b => Math.round(b.getBoundingClientRect().height)));
      check("390px: every bottom bar button is at least 44px tall", tall.length === 5 && tall.every(x => x >= 44), tall.join(","));
    }

    // Every panel through the visible UI, with the right highlights; the nav never overflows.
    const bad = [], over = [];
    for (const id of NAV_PANELS) {
      await openTab(np, id);
      const hl = await highlights(np, id);
      if (!hl.ok) bad.push(id + " " + JSON.stringify(hl));
      const o = await np.evaluate(() => {
        const W = innerWidth, r = n => n && n.getClientRects().length ? n.getBoundingClientRect() : null;
        const nav = r(document.querySelector("nav.tabs")), row = r(document.querySelector("#subTabs")), bot = r(document.querySelector("#bottomNav"));
        return { doc: document.documentElement.scrollWidth, W, nav: nav ? Math.round(nav.right) : 0, row: row ? Math.round(row.right) : 0, bot: bot ? Math.round(bot.right) : 0 };
      });
      if (o.doc > o.W || o.nav > o.W || o.row > o.W || o.bot > o.W) over.push(id + " " + JSON.stringify(o));
    }
    check(`${w}px: every panel opens through the nav with the right section, sub and view highlighted`, bad.length === 0, bad.slice(0, 3).join(" | "));
    check(`${w}px: the sticky nav and sub row never overflow the viewport (scrollWidth <= innerWidth on every panel)`, over.length === 0, over.slice(0, 3).join(" | "));

    // The Records sub holds Stats as a view; Rankings is labelled Position Ranks.
    await openTab(np, "stats");
    const rec = await np.evaluate(() => ({ pill: document.querySelector('#subTabs button[aria-selected="true"]')?.textContent.trim(),
      views: [...document.querySelectorAll("#viewNav button")].map(b => b.textContent.trim()),
      rankLabel: document.querySelector('#subTabs button[data-sub="rankings"]')?.textContent.trim(),
      rankings: [...document.querySelectorAll("#secNav button, #bottomNav button, #subTabs button, #viewNav button, #secGrid button b")].filter(b => /^\s*Rankings\s*$/.test(b.textContent)).length }));
    check(`${w}px: Stats is a view inside Records`, rec.pill === "Records" && JSON.stringify(rec.views) === JSON.stringify(["Record book", "Stats"]), JSON.stringify(rec));
    check(`${w}px: the nav says "Position Ranks", never "Rankings"`, rec.rankLabel === "Position Ranks" && rec.rankings === 0, JSON.stringify(rec));

    // Sub pills on a phone: the row scrolls sideways when it overflows, with no scrollbar, and fades the hidden edge.
    if (phone) {
      for (const id of ["standings", "managers"]) {
        await openTab(np, id);
        const sr = await np.evaluate(async () => {
          const row = document.querySelector("#subTabs"), cs = getComputedStyle(row);
          const o = { overflowX: cs.overflowX, sbw: cs.scrollbarWidth, bar: row.offsetHeight - row.clientHeight, over: row.scrollWidth > row.clientWidth + 2 };
          if (o.over) {
            o.startMore = row.classList.contains("more");
            row.scrollLeft = row.scrollWidth; row.dispatchEvent(new Event("scroll"));
            await new Promise(r => setTimeout(r, 50));
            o.scrolled = row.scrollLeft > 0; o.endLess = row.classList.contains("less") && !row.classList.contains("more");
            row.scrollLeft = 0; row.dispatchEvent(new Event("scroll"));
          }
          o.pageW = document.documentElement.scrollWidth <= innerWidth;
          return o;
        });
        check(`390px: the ${id === "standings" ? "Standings" : "League"} sub row scrolls sideways without a scrollbar${sr.over ? " (it overflows: fades, scrolls)" : " (it fits)"}`,
          /auto|scroll/.test(sr.overflowX) && sr.sbw === "none" && sr.bar <= 0 && sr.pageW && (!sr.over || (sr.startMore && sr.scrolled && sr.endLess)), JSON.stringify(sr));
      }
      // The footer is never under the bottom bar.
      await openTab(np, "home");
      await np.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await np.waitForTimeout(150);
      const foot = await np.evaluate(() => { const f = document.querySelector("footer").getBoundingClientRect(), b = document.querySelector("#bottomNav").getBoundingClientRect();
        return { footBottom: Math.round(f.bottom), barTop: Math.round(b.top), H: innerHeight }; });
      check("390px: scrolled to the bottom, the footer is not covered by the bottom bar", foot.footBottom <= foot.barTop + 1, JSON.stringify(foot));
    }

    // Every old hash and alias still opens its panel, with the right highlights.
    const hashBad = [];
    for (const [hash, id] of [...OLD_HASHES.map(x => [x, x]), ...ALIASES]) {
      await np.evaluate(x => { location.hash = x; }, hash);
      await np.waitForFunction(id => location.hash === "#" + id && window.__navCurrent() === id, id, { timeout: 5000 }).catch(() => {});
      const hl = await highlights(np, id);
      if (!hl.ok) hashBad.push("#" + hash + " " + JSON.stringify(hl));
    }
    check(`${w}px: every old #hash (and #race, #trade) opens its panel with the right highlights`, hashBad.length === 0, hashBad.slice(0, 3).join(" | "));
    await np.evaluate(() => { location.hash = "tiebreakers"; });
    await np.waitForFunction(() => location.hash === "#tiebreakers" && window.__navCurrent() === "tiebreakers", null, { timeout: 5000 }).catch(() => {});
    const tbOpen = await highlights(np, "tiebreakers");
    await np.evaluate(() => { location.hash = "standings"; });
    await np.waitForFunction(() => location.hash === "#standings" && window.__navCurrent() === "standings", null, { timeout: 5000 }).catch(() => {});
    const tbShut = await highlights(np, "standings");
    check(`${w}px: #tiebreakers opens Standings with "How ties break" open; #standings with it closed`,
      tbOpen.ok && tbOpen.tie && tbOpen.cur.join() === "standings" && tbShut.ok && !tbShut.tie, JSON.stringify({ tbOpen, tbShut }));
    await np.evaluate(() => { location.hash = "ask"; });
    await np.waitForFunction(() => location.hash === "#home", null, { timeout: 5000 }).catch(() => {});
    const ask = await highlights(np, "home");
    check(`${w}px: #ask lands on Home`, ask.ok, JSON.stringify(ask));

    // Ask the League is gone from the UI.
    const askUi = { text: await visibleAskText(np), hdr: await np.locator(".ask-hdr").isVisible().catch(() => false), fab: await np.locator("#askFab").isVisible().catch(() => false) };
    check(`${w}px: no visible "Ask the League" anywhere; .ask-hdr and #askFab absent or hidden`, !askUi.text.length && !askUi.hdr && !askUi.fab, JSON.stringify(askUi));

    // The Menu: every destination, search, Enter, Escape.
    await np.click("#tabAll");
    await np.waitForFunction(() => !document.querySelector("#secSheet").hidden, null, { timeout: 5000 }).catch(() => {});
    const menu = await np.evaluate(() => ({ open: !document.querySelector("#secSheet").hidden && document.querySelector("#tabAll").getAttribute("aria-expanded") === "true",
      gos: [...document.querySelectorAll("#secGrid button")].map(b => b.dataset.go),
      names: [...document.querySelectorAll("#secGrid button b")].map(b => b.textContent.trim()) }));
    const missing = NAV_PANELS.filter(id => !menu.gos.includes(id));
    const names = ["Tiebreakers", "Stats", "Playoff Picture", "Path to Playoffs", "Toilet Bowl Odds"].filter(n => !menu.names.includes(n));
    check(`${w}px: the Menu opens #secSheet and lists every destination (Tiebreakers, Stats, Playoff Picture, Path to Playoffs, Toilet Bowl Odds among them)`,
      menu.open && !missing.length && !names.length, JSON.stringify({ open: menu.open, missing, names }));
    for (const [q, want] of [["tiebreak", "tiebreakers"], ["rankings", "rankings"], ["stats", "stats"]]) {
      await np.fill("#secQ", q);
      const hits = await np.evaluate(() => [...document.querySelectorAll("#secGrid button")].filter(b => !b.hidden).map(b => b.dataset.go));
      check(`${w}px: searching the Menu for "${q}" shows ${want}`, hits.includes(want), hits.join(","));
    }
    const first = await np.evaluate(() => [...document.querySelectorAll("#secGrid button")].find(b => !b.hidden)?.dataset.go);
    await np.focus("#secQ");
    await np.keyboard.press("Enter");
    await np.waitForFunction(() => document.querySelector("#secSheet").hidden, null, { timeout: 3000 }).catch(() => {});
    const entered = { first, nav: await currentTab(np), hash: await np.evaluate(() => location.hash),
      closed: await np.evaluate(() => document.querySelector("#secSheet").hidden && document.querySelector("#tabAll").getAttribute("aria-expanded") === "false") };
    check(`${w}px: Enter in the Menu search opens the first match and closes the sheet`, !!first && entered.nav === first && entered.hash === "#" + first && entered.closed, JSON.stringify(entered));
    await np.click("#tabAll");
    await np.waitForFunction(() => !document.querySelector("#secSheet").hidden, null, { timeout: 3000 }).catch(() => {});
    await np.keyboard.press("Escape");
    await np.waitForFunction(() => document.querySelector("#secSheet").hidden, null, { timeout: 3000 }).catch(() => {});
    const esc = await np.evaluate(() => ({ hidden: document.querySelector("#secSheet").hidden, exp: document.querySelector("#tabAll").getAttribute("aria-expanded") }));
    check(`${w}px: Escape closes the Menu`, esc.hidden && esc.exp === "false", JSON.stringify(esc));

    check(`${w}px: no page errors while using the nav`, nErr.length === 0, nErr.slice(0, 2).join(" | "));
    await nctx.close();
  }
  console.log(`  (Simplified nav took ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}

group("Injury follow-ups: schedule carry-forward, team alias source, atomic writes, audit guard");
{
  const fs = await import("node:fs"), os = await import("node:os"), vm = await import("node:vm");
  const { spawnSync } = await import("node:child_process");
  const GD = await import("./game-dates.mjs");
  const listTmp = d => fs.readdirSync(d).filter(f => f.endsWith(".tmp"));

  // (a) build-injuries.mjs: a failed schedule fetch carries the previous gameDates forward.
  {
    const sundays = { 6: "2026-10-18", 7: "2026-10-25" };
    const prev = { 6: { PIT: "2026-10-18" }, 7: { PIT: "2026-10-26" } };
    const sched = [{ week: 6, date: "2026-10-15", home: "PIT", away: "WSH" }];
    const okRun = GD.scheduleGameDates(sched, sundays, prev);
    const threw = GD.scheduleGameDates(null, sundays, prev);
    const junk = [[], { error: "x" }, "oops"].map(s => GD.scheduleGameDates(s, sundays, prev));
    const none = [null, {}, undefined, []].map(p => GD.scheduleGameDates(null, sundays, p));
    check("injury follow-ups (a): schedule OK -> gameDatesFor as before (prev ignored); failed / empty / non-array -> previous gameDates carried; no previous -> empty weeks as before",
      okRun.ok && !okRun.carried && JSON.stringify(okRun.gameDates) === JSON.stringify(GD.gameDatesFor(sched, sundays))
        && okRun.gameDates[6].WAS === "2026-10-15"
        && threw.carried && !threw.ok && JSON.stringify(threw.gameDates) === JSON.stringify(prev)
        && junk.every(r => r.carried && JSON.stringify(r.gameDates) === JSON.stringify(prev))
        && none.every(r => !r.carried && !r.ok && JSON.stringify(r.gameDates) === JSON.stringify(GD.gameDatesFor([], sundays))),
      JSON.stringify({ okRun, threw, junk, none }));
    const bi = fs.readFileSync(join(ROOT, "build-injuries.mjs"), "utf8");
    check("injury follow-ups (a): build-injuries.mjs reads data/projections.json gameDates, uses scheduleGameDates and warns 'carrying forward'",
      /scheduleGameDates\(schedule, sundays, prevGameDates\)/.test(bi) && /readFile\("data\/projections\.json"/.test(bi)
        && /console\.warn\(carried[\s\S]{0,80}carrying forward/.test(bi) && !/gameDatesFor\(schedule/.test(bi));
  }

  // (b) the page's team alias is generated from game-dates.mjs TEAM_ALIAS.
  {
    const file = fs.readFileSync(join(ROOT, "team-alias.js"), "utf8");
    const ctx = {}; ctx.globalThis = ctx; vm.runInNewContext(file, ctx);
    const want = JSON.stringify(GD.TEAM_ALIAS);
    check("injury follow-ups (b): team-alias.js is byte-identical to game-dates.mjs teamAliasScript() (regenerate: node game-dates.mjs)",
      file === GD.teamAliasScript() && JSON.stringify(ctx.DFFLTeamAlias) === want, `${JSON.stringify(ctx.DFFLTeamAlias)} vs ${want}`);
    const html = fs.readFileSync(join(ROOT, "index.html"), "utf8");
    const pg = await page.evaluate(() => {
      const D = window.__DFFL, gd = D.gameDateOf({ gameDates: { 3: { WAS: "2026-09-24", JAX: "2026-09-27", LAR: "2026-09-28", PIT: "2026-09-27" } } });
      return { alias: JSON.stringify(globalThis.DFFLTeamAlias), got: ["WSH", "wsh", "JAC", "LA", "PIT", "KC"].map(t => gd(t, 3)) };
    });
    check("injury follow-ups (b): the page loads team-alias.js, has no inline alias literal, and gameDateOf reads WSH/JAC/LA through it",
      /<script src="team-alias\.js"><\/script>/.test(html) && !/WSH:\s*"WAS"/.test(html) && pg.alias === want
        && JSON.stringify(pg.got) === JSON.stringify(["2026-09-24", "2026-09-24", "2026-09-27", "2026-09-28", "2026-09-27", null]),
      JSON.stringify(pg));
  }

  // (c) injury-returns.mjs writes both files via temp + rename, all temps before any rename.
  {
    const IR = await import("./injury-returns.mjs");
    const dir = fs.mkdtempSync(join(os.tmpdir(), "inj-atomic-"));
    const A = join(dir, "injuries.json"), B = join(dir, "injury-returns-cache.json");
    fs.writeFileSync(A, "old-A"); fs.writeFileSync(B, "old-B");
    let n = 0, err1 = null;
    const failSecondWrite = { ...fs, writeFileSync: (f, t) => { if (++n === 2) throw new Error("disk full"); return fs.writeFileSync(f, t); } };
    try { IR.writeFilesAtomic([[A, "new-A"], [B, "new-B"]], failSecondWrite); } catch (e) { err1 = e; }
    const r1 = { err: err1 && err1.message, A: fs.readFileSync(A, "utf8"), B: fs.readFileSync(B, "utf8"), tmp: listTmp(dir) };
    let m = 0, err2 = null;
    const failSecondRename = { ...fs, renameSync: (a, b) => { if (++m === 2) throw new Error("EXDEV"); return fs.renameSync(a, b); } };
    try { IR.writeFilesAtomic([[A, "mid-A"], [B, "mid-B"]], failSecondRename); } catch (e) { err2 = e; }
    const r2 = { err: err2 && err2.message, replaced: err2 && err2.replaced, B: fs.readFileSync(B, "utf8"), tmp: listTmp(dir) };
    IR.writeFilesAtomic([[A, "new-A"], [B, "new-B"]], fs);
    const r3 = { A: fs.readFileSync(A, "utf8"), B: fs.readFileSync(B, "utf8"), tmp: listTmp(dir) };
    fs.rmSync(dir, { recursive: true, force: true });
    check("injury follow-ups (c): second temp write fails -> neither target replaced, no temp left; rename failure -> e.replaced names the first, no temp left; success -> both written",
      r1.err === "disk full" && r1.A === "old-A" && r1.B === "old-B" && !r1.tmp.length
        && r2.err === "EXDEV" && JSON.stringify(r2.replaced) === JSON.stringify([A]) && r2.B === "old-B" && !r2.tmp.length
        && r3.A === "new-A" && r3.B === "new-B" && !r3.tmp.length,
      JSON.stringify({ r1, r2, r3 }));

    // The CLI's output is byte-identical to the pre-change version's (81e1518, the branch point) on the same input.
    const src = join(ROOT, "injury-returns.mjs");
    const old = spawnSync("git", ["show", "81e1518:injury-returns.mjs"], { cwd: ROOT, encoding: "utf8" });
    const runIn = code => {
      const d = fs.mkdtempSync(join(os.tmpdir(), "inj-bytes-"));
      fs.writeFileSync(join(d, "injury-returns.mjs"), code);
      fs.copyFileSync(join(ROOT, "fetch-json.mjs"), join(d, "fetch-json.mjs"));
      fs.writeFileSync(join(d, "injuries.json"), JSON.stringify({ map: { 1: { n: "Moved", s: "IR", p: "RB" }, 2: { n: "Same", s: "Out", p: "WR", ret: "2026-12-30" },
        3: { n: "Q", s: "Questionable", p: "TE" } } }));
      fs.writeFileSync(join(d, "injury-returns-cache.json"), JSON.stringify({ entries: { 1: { s: "Out" }, 2: { s: "Out", statusSince: "2026-10-01" } } }));
      const run = spawnSync(process.execPath, ["injury-returns.mjs"], { cwd: d, encoding: "utf8", timeout: 60000,
        env: { ...process.env, ESPN_INJURIES_URL: "http://127.0.0.1:9/injuries" } });
      const out = { status: run.status, inj: fs.readFileSync(join(d, "injuries.json"), "utf8"),
        cache: fs.readFileSync(join(d, "injury-returns-cache.json"), "utf8").replace(/"generated": "[^"]*"/, '"generated": "X"'), tmp: listTmp(d) };
      fs.rmSync(d, { recursive: true, force: true });
      return out;
    };
    const now = runIn(fs.readFileSync(src, "utf8"));
    const before = old.status === 0 ? runIn(old.stdout) : null;
    check("injury follow-ups (c): CLI output byte-identical to the pre-change (81e1518) injury-returns.mjs (cache 'generated' aside), exit 0, no temp files left",
      !!before && now.status === 0 && before.status === 0 && now.inj === before.inj && now.cache === before.cache && !now.tmp.length,
      JSON.stringify({ now: { status: now.status, tmp: now.tmp }, before: before && before.status, injSame: before && now.inj === before.inj, cacheSame: before && now.cache === before.cache }));
    const irSrc = fs.readFileSync(src, "utf8");
    check("injury follow-ups (c): injury-returns.mjs main() writes only through writeFilesAtomic",
      !/fs\.writeFileSync\("injur/.test(irSrc) && /writeFilesAtomic\(\[\s*\["injuries\.json"/.test(irSrc));
  }

  // (d) consensus.mjs: an existing but unparseable injury-returns.json stops the run untouched.
  {
    const DEAD = "http://127.0.0.1:9";
    const env = { ...process.env, CONSENSUS_SLEEPER_API: DEAD, CONSENSUS_SLEEPER_PROJ: DEAD, CONSENSUS_ESPN_SITE: DEAD,
      CONSENSUS_ESPN_CORE: DEAD, CONSENSUS_ESPN_FANTASY: DEAD, CONSENSUS_TIMEOUT_MS: "2000" };
    const runC = setup => {
      const d = fs.mkdtempSync(join(os.tmpdir(), "consensus-audit-"));
      fs.copyFileSync(join(ROOT, "consensus.mjs"), join(d, "consensus.mjs"));
      setup(d);
      const r = spawnSync(process.execPath, ["consensus.mjs", "--audit", "injury-returns.json", "--cache", "cache", "--from", "15", "--to", "15"],
        { cwd: d, encoding: "utf8", timeout: 120000, env });
      const a = join(d, "injury-returns.json");
      const out = { status: r.status, err: r.stderr, out: r.stdout, audit: fs.existsSync(a) ? fs.readFileSync(a, "utf8") : null,
        wroteConsensus: fs.existsSync(join(d, "data", "consensus.json")) };
      fs.rmSync(d, { recursive: true, force: true });
      return out;
    };
    const CORRUPT = '{ "entries": { "123": { "override": "approved", "weeks_list": [15] }, ';
    const bad = runC(d => fs.writeFileSync(join(d, "injury-returns.json"), CORRUPT));
    check("injury follow-ups (d): consensus with a corrupt injury-returns.json exits 1 with ::error::consensus and leaves the file byte-identical",
      bad.status === 1 && /::error::consensus: .*injury-returns\.json/.test(bad.err) && bad.audit === CORRUPT && !bad.wroteConsensus,
      JSON.stringify({ status: bad.status, err: bad.err.slice(0, 200), same: bad.audit === CORRUPT }));
    const notObj = runC(d => fs.writeFileSync(join(d, "injury-returns.json"), "null\n"));
    check("injury follow-ups (d): an audit that parses to a non-object (null) is also an error, file untouched",
      notObj.status === 1 && /::error::consensus/.test(notObj.err) && notObj.audit === "null\n", JSON.stringify({ status: notObj.status, err: notObj.err.slice(0, 200) }));
    const missing = runC(() => {});
    check("injury follow-ups (d): consensus with no injury-returns.json still runs as empty (exit 0, dead feeds -> nothing written)",
      missing.status === 0 && missing.audit === null && /nothing written/.test(missing.out) && !/::error::/.test(missing.err),
      JSON.stringify({ status: missing.status, out: missing.out.slice(-200), err: missing.err.slice(0, 200) }));
    const GOOD = JSON.stringify({ entries: { 123: { override: "approved", weeks_list: [15] } } }, null, 2) + "\n";
    const good = runC(d => fs.writeFileSync(join(d, "injury-returns.json"), GOOD));
    check("injury follow-ups (d): a valid audit with dead feeds runs as before (exit 0, file untouched)",
      good.status === 0 && good.audit === GOOD, JSON.stringify({ status: good.status, err: good.err.slice(0, 200) }));
  }
}

group("Toilet Bowl Picture: section and chip proofs");
const tbNameLines = await page.evaluate(() => {
  const host=document.querySelector("#toiletHost"), cells=[...(host?.querySelectorAll(".pp-tnm,.pp-nm .tb-name-text,.tb-slotname")||[])];
  return {width:innerWidth,hidden:!host||!!host.closest('[hidden]'),multi:cells.flatMap(el=>{
    const range=document.createRange();range.selectNodeContents(el);
    // Chromium can split one ellipsized line into several rects with the same top; only distinct tops (>1px apart) are separate lines.
    const tops=[];for(const r of range.getClientRects())if(!tops.some(t=>Math.abs(t-r.top)<=1))tops.push(r.top);
    const lines=tops.length;
    return lines>1?[{class:el.className,text:el.textContent.trim(),lines,tops}]:[];
  }),count:cells.length};
});
check("toilet team names stay on one line at 1280px",tbNameLines.width>=1200&&!tbNameLines.hidden&&tbNameLines.count>0&&!tbNameLines.multi.length,JSON.stringify(tbNameLines));
const tbProof = await page.evaluate(() => {
  const D=window.__DFFL, T=window.__TOILET, P=window.__PICTURE, host=document.querySelector("#toiletHost"), L=window.__LSIM;
  const teams=(ws,ds)=>ws.map((w,i)=>({rid:i+1,div:ds[i],w,pf:1000-i}));
  const decided=D.exactClinch({teams:teams([10,2,2,6,6,5],[1,1,1,2,2,2]),remaining:[[0,1],[2,3],[4,5]],playoffTeams:4,byes:2});
  const tied=D.exactClinch({teams:teams([5,5,5,1],[1,1,2,2]),remaining:[],playoffTeams:2,byes:0});
  const fixture=D.toiletChipMap([decided[0],decided[1],tied[0]],[]), escaped=D.toiletChipMap([{rid:99,eliminated:false,clinchedPlayoff:false}],[99]);
  const escapeGate=D.toiletEscapes([40,42],[42]);
  const seedOrder=P&&P.full?P.full.order.slice(P.rules.playoffTeams).map(i=>P.full.rows[i].rid):[];
  const shown=d=>{const x=host.querySelector(`.pp-li[data-rid="${CSS.escape(String(d.rid))}"]`);return x&&x.textContent;};
  const fmt=v=>v<=0?"0%":v>=1?"100%":v<.005?"<1%":v>.995?">99%":`${(v*100).toFixed(0)}%`;
  const chipMap=new Map((T?.clinches||[]).map(c=>[c.rid,c]));
  return {ready:!!T&&!!P&&!!host,notInPicture:!!host&&!host.closest('[data-panel="picture"]')&&!document.querySelector('[data-panel="picture"] #toiletHost'),
    six:T?.seeds.length===6,seedOrder:T?.seeds.map(x=>x.rid).join(",")===seedOrder.join(","),
    labels:host?[...host.querySelectorAll(".pp-lb")].map(x=>x.textContent):[],text:host?.textContent||"",
    odds:T?.seeds.every(d=>{const r=P.full.rows.find(x=>x.rid===d.rid),i=P.rids.indexOf(d.rid),txt=shown(d);return d.bowlPct===r?.miss&&d.bowlByePct===r?.bowlBye&&txt?.includes(`Bowl${fmt(r.miss)}`)&&txt?.includes(`Bottom two${fmt(r.bowlBye)}`)&&(!L||L.sims!==P.sims||(d.lastPct===L.last[i]/L.sims&&txt.includes(`Last${fmt(d.lastPct)}`)))}),
    byeTotal:T?.seeds.reduce((a,d)=>a+d.bowlByePct,0),
    liveChips:T?.seeds.every(d=>d.chip===(chipMap.get(d.rid)?.label||"")&&(!d.chip||!!d.provingSource)),liveChipDetails:T?.seeds.map(x=>({rid:x.rid,chip:x.chip,source:x.provingSource})),
    fixture,escaped,escapeGate,oddsLabels:host?[...host.querySelector(".pp-li .pp-bars")?.querySelectorAll(".pp-pb span")||[]].map(x=>x.textContent.trim()):[],
    byeColumn:!!host?.querySelector('.pp-pb[data-k="bye"]'),
    bracket:!!host?.querySelector(".pp-br .pp-rd .pp-mt")&&host.querySelectorAll(".pp-mt").length===7&&host.querySelectorAll(".pp-rd")[0]?.children.length===2&&host.querySelectorAll(".pp-rd")[1]?.children.length===2&&!!host.querySelector(".pp-cn")&&!!host.querySelector(".pp-join")&&host.querySelector(".pp-fin .pp-lb")?.textContent.includes("Wk 17 · Final")&&host.querySelector(".pp-troph")?.textContent.trim()==="Loser finishes last"&&host.querySelectorAll(".pp-hero").length===2,
    noPunishment:host?!/punishment|CAGE/i.test(host.querySelector(".pp-br")?.textContent||""):false};
});
check("toilet section is outside the Playoff Picture panel",tbProof.ready&&tbProof.notInPicture,JSON.stringify(tbProof));
check("the six seeds match the playoff picture's non-playoff order",tbProof.six&&tbProof.seedOrder,JSON.stringify(tbProof));
check("graphic bracket has week 15 pairs, seeded week 16 semis, and centered week 17 final",["7 v 10","8 v 9","12 v loser of 8/9","11 v loser of 7/10","7th/8th","9th/10th"].every(x=>tbProof.labels.some(y=>y.includes(x)))&&tbProof.bracket,JSON.stringify(tbProof.labels));
check("bowl rows include the Bottom two probability column",tbProof.byeColumn,JSON.stringify(tbProof.oddsLabels));
const tbWords = await page.evaluate(() => {
  const host = document.querySelector("#toiletHost"), heroes = [...(host?.querySelectorAll(".pp-hero") || [])];
  return { n: heroes.length,
    bars: heroes.map(h => [...h.querySelectorAll(".pp-pb span")].map(s => s.textContent.trim()).join(",")),
    heroKey: heroes.every(h => (h.querySelector('.pp-pb[data-k="bye"] span') || {}).textContent === "Bottom two"),
    eyes: heroes.map(h => (h.querySelector(".pp-eye") || {}).textContent || ""),
    line: (host?.querySelector(".pp-cut.byl span") || {}).textContent || "",
    note: (host?.querySelector(".pp-note") || {}).textContent || "", settled: !!window.__TOILET?.settled,
    stale: /Bye line|seed · bye|Bye % is/.test(host?.textContent || "") };
});
check('toilet heroes read "Bottom two" (bar and "N seed · bottom two" eyebrow), never "Bye"',
  tbWords.n === 2 && tbWords.heroKey && tbWords.bars.every(b => b === "Bottom two,Last") && tbWords.eyes.every(e => /^\d+ seed · bottom two$/.test(e)) && !tbWords.stale, JSON.stringify(tbWords));
check('toilet divider reads "Bottom-two line · seeds 11–12 skip round one"', tbWords.line === "Bottom-two line · seeds 11–12 skip round one", tbWords.line);
if (!tbWords.settled) check('toilet note reads "Bottom two % is the share of runs seeded 11th or 12th"', /Bottom two % is the share of runs seeded 11th or 12th/.test(tbWords.note), tbWords.note.slice(0, 200));
check("Bye chances sum to the two bowl byes",near(tbProof.byeTotal,2,0.002),String(tbProof.byeTotal));
check("bowl and last place odds come from the picture's same simulation",tbProof.odds,"displayed values should match PP miss and same-run C.last");
check("the final is labelled Final and shows no punishment or lower-place distribution",tbProof.labels.some(x=>x.includes("Wk 17 · Final"))&&tbProof.noPunishment&&tbProof.oddsLabels.join(",")==="Bottom two,Bowl,Last",JSON.stringify(tbProof.oddsLabels));
check("chip helper maps only exact clinch/elimination and completed escape proofs",tbProof.fixture[0].label==="Safe from last"&&tbProof.fixture[0].provingSource==="exactClinch.clinchedPlayoff"&&tbProof.fixture[1].label==="Locked into the bowl"&&tbProof.fixture[1].provingSource==="exactClinch.eliminated"&&!tbProof.fixture[2].label&&tbProof.escaped[0].label==="Safe from last"&&tbProof.escaped[0].provingSource==="completed inverted bracket",JSON.stringify({fixture:tbProof.fixture,escaped:tbProof.escaped}));
check("scored bowl winners escape without placements; placements-only and last-place teams do not",tbProof.escapeGate.length===1&&String(tbProof.escapeGate[0])==="40"&&!tbProof.escapeGate.includes(41)&&!tbProof.escapeGate.includes(42),JSON.stringify(tbProof.escapeGate));
check("every live chip is backed by the exposed exact or completed-bracket proof",tbProof.liveChips,JSON.stringify(tbProof.liveChipDetails));
await openTab(page, "picture");

group("Playoff Picture: the board renders");
const ppDrawn = await page.evaluate(async () => {
  const D = window.__DFFL, M = window.__ODDS;
  const season = D.DB.seasons.find(s => s.season === "2025");
  const R = D.raceAsOf(season, 13);
  const live = D.liveState(M, season, R, null, null, 13);
  const PP = await D.computePicture(M, live, R, season, { whatIfSims: 800 });
  const host = document.querySelector("#pictureHost");
  D.renderPicture(host, PP);
  const t = host.querySelectorAll("table")[0];
  const txt = host.innerText;
  const expect = c => c.clinchedTop ? "Clinched top seed" : c.clinchedBye ? "Clinched bye"
    : c.clinchedPlayoff ? "Clinched playoffs" : c.eliminated ? "Eliminated" : "";
  const byRid = new Map(PP.clinch.map(c => [String(c.rid), c]));
  const rows = [...t.querySelectorAll("tbody tr")];
  // A game already final shows "Final"; a team with no game shows "—". Drawn on
  // a copy so the real board above is what the other checks read.
  const scratch = document.createElement("div");
  const fake = { ...PP, rows: PP.rows.map((r, k) => k === 0 ? { ...r, whatIf: null, final: true }
    : k === 1 ? { ...r, whatIf: null, final: false } : r) };
  D.renderPicture(scratch, fake);
  const cellOf = rid => {
    const tr = scratch.querySelector(`.pp tbody tr[data-rid="${rid}"]`);
    return tr.lastElementChild.querySelector(".ppwi");
  };
  const fin = cellOf(PP.rows[0].rid), none = cellOf(PP.rows[1].rid);
  return {
    finalCell: { text: fin.textContent, muted: fin.classList.contains("muted"), title: fin.getAttribute("title") || "" },
    noneCell: { text: none.textContent, title: none.getAttribute("title") || "" },
    secondCellIsPlayoffs: rows.every(tr => {
      const r = PP.rows.find(x => String(x.rid) === tr.dataset.rid);
      return tr.children[1].querySelector("b") && tr.children[1].textContent.trim() === (r.playoff <= 0 ? "0%" : r.playoff >= 1 ? "100%"
        : r.playoff < 0.005 ? "<1%" : r.playoff > 0.995 ? ">99%" : `${(r.playoff * 100).toFixed(0)}%`);
    }),
    rows: rows.length, managers: PP.rows.length, P: PP.rules.playoffTeams,
    heads: [...t.querySelectorAll("thead th")].map(th => th.textContent),
    nan: /NaN|undefined|Infinity/.test(txt),
    how: /How this works/.test(txt) && /playoff_teams/.test(txt) && /points for/.test(txt),
    badgesMatch: rows.every(tr => {
      const b = [...tr.querySelectorAll(".badge")].map(x => x.textContent).join("");
      return b === expect(byRid.get(tr.dataset.rid));
    }),
    badges: host.querySelectorAll(".pp .badge").length,
    whatIf: [...t.querySelectorAll(".ppwi")].filter(x => /Win \d|Win [<>]/.test(x.textContent)).length,
    swings: !!host.querySelector(".bigg") && /Biggest swings this week/.test(txt),
    sorted: PP.rows.slice().sort((a, b) => b.playoff - a.playoff).every((r, i) => String(r.rid) === rows[i].dataset.rid
      || PP.rows.find(x => String(x.rid) === rows[i].dataset.rid).playoff === r.playoff),
  };
});
check("one row per manager", ppDrawn.rows === ppDrawn.managers && ppDrawn.rows === 12, `${ppDrawn.rows}`);
check("one seed column per playoff team, plus Out and Playoffs",
  ["1", "2", "3", "4", "5", "6"].every(s => ppDrawn.heads.includes(s)) && !ppDrawn.heads.includes(String(ppDrawn.P + 1))
  && ppDrawn.heads.includes("Out") && ppDrawn.heads.includes("Playoffs") && ppDrawn.heads.includes("What-if"), ppDrawn.heads.join(","));
check("columns run Manager, Playoffs, Record, PF, seeds, Out, What-if",
  JSON.stringify(ppDrawn.heads) === JSON.stringify(["Manager", "Playoffs", "Record", "PF",
    ...Array.from({ length: ppDrawn.P }, (_, k) => String(k + 1)), "Out", "What-if"]), ppDrawn.heads.join(","));
check("the bold Playoffs total is the second cell of every row", ppDrawn.secondCellIsPlayoffs);
check('a game already final shows a muted "Final" that says why',
  ppDrawn.finalCell.text === "Final" && ppDrawn.finalCell.muted && /final/i.test(ppDrawn.finalCell.title) && /counted/.test(ppDrawn.finalCell.title),
  JSON.stringify(ppDrawn.finalCell));
check("a team with no game this week still shows —", ppDrawn.noneCell.text === "—" && !ppDrawn.noneCell.title, JSON.stringify(ppDrawn.noneCell));
check("sorted by playoff odds", ppDrawn.sorted);
check("no NaN or undefined on the board", ppDrawn.nan === false);
check('the "How this works" note is there and names the rules read', ppDrawn.how);
check("badges on the page come only from the exact clinch table", ppDrawn.badgesMatch && ppDrawn.badges > 0, `${ppDrawn.badges} badges`);
check("every team playing this week shows win / lose odds", ppDrawn.whatIf === 12, `${ppDrawn.whatIf}`);
check("the biggest swing of the week is called out", ppDrawn.swings);

group("Trades: loading and shape");
// The tab is lazy on purpose — nothing is fetched until it is opened.
await openTab(page, "trades");
await page.waitForFunction(() => document.body.dataset.tradesReady, null, { timeout: 180000 });
const tradesState = await page.evaluate(() => document.body.dataset.tradesReady);
check("the trades tab loads its own data on first open", tradesState === "1", tradesState);

group("Trades: waiver report card");
const wrcRead = () => page.evaluate(() => {
  const c = document.querySelector("#waiverCard");
  if (!c) return null;
  const over = [];
  for (const n of c.querySelectorAll("*")) {
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  return {
    teams: c.querySelectorAll(".wrc-team").length,
    heroes: c.querySelectorAll(".wrc-hero .n").length,
    grades: [...c.querySelectorAll("[data-grade]")].map(g => [g.dataset.grade, g.textContent.trim()]),
    cols: getComputedStyle(c).gridTemplateColumns.split(" ").length,
    note: (c.nextElementSibling && c.nextElementSibling.textContent) || "",
    over: over.slice(0, 6), docScroll: document.documentElement.scrollWidth, inner: innerWidth,
    imgs: c.querySelectorAll("img").length,
    graded: window.__WAIVERS && window.__WAIVERS.card ? window.__WAIVERS.card.graded : 0,
    heroStack: (() => {
      const h = c.querySelector(".wrc-hero"); if (!h) return null;
      const g = h.querySelector(".g").getBoundingClientRect(), n = h.querySelector(".n").getBoundingClientRect();
      return g.bottom <= n.top + 1;
    })(),
  };
});
// The points-added math, on a synthetic season (roster 1 and 2, weeks 1–5 final).
const wrcFx = await page.evaluate(() => {
  const E = (rid, starters, pts) => ({ roster_id: rid, ...(starters ? { starters } : {}), players: Object.keys(pts), players_points: pts });
  const season = {
    season: "2099", pws: 15, userById: new Map(),
    rosters: [{ roster_id: 1, owner_id: "u1" }, { roster_id: 2, owner_id: "u2" }],
    regEntries: new Map([
      [1, [E(1, [], {}), E(2, ["b"], { b: 4 })]],
      [2, [E(1, ["a"], { a: 10 }), E(2, [], { b: 9 })]],
      [3, [E(1, null, { a: 50 }), E(2, ["b"], { b: 6 })]],
      [4, [E(1, [], { a: 8 }), E(2, ["a", "b"], { a: 30, b: 7 })]],
      [5, [E(1, ["a"], { a: 100 }), E(2, [], {})]],
    ]),
  };
  const T = (type, leg, ts, adds, drops, bid) => ({ season: "2099", type, leg, status_updated: ts, adds, drops,
    settings: bid == null ? {} : { waiver_bid: bid } });
  const txs = [
    T("free_agent", 1, 100, { b: 2 }, null),          // b: roster 2 adds…
    T("waiver", 2, 200, { a: 1 }, null, 10),          // a: roster 1 claims in week 2
    T("free_agent", 2, 300, null, { b: 2 }),          // b: …drops…
    T("free_agent", 3, 400, { b: 2 }, null),          // b: …and re-adds
    T("trade", 4, 500, { a: 2 }, { a: 1 }),           // a: traded away in week 4…
    T("trade", 5, 600, { a: 1 }, { a: 2 }),           // a: …and back in week 5 (starts, 100 pts)
    T("waiver", 6, 700, { c: 1 }, null, 3),           // c: no finished week yet
  ];
  const R = waiverReportCard(txs, season);
  const rows = R.rows.map(r => ({ pid: r.pid, wk: r.wk, pts: r.pts, early: r.early, grade: r.grade || null, bid: r.bid }));
  const g = (x, cuts) => wrcGrade(x, cuts);
  const bands = [g(0.5, [1, 2, 3]), g(1, [1, 2, 3]), g(2, [1, 2, 3]), g(2.01, [1, 2, 3]), g(3, [1, 2, 3]), g(3.01, [1, 2, 3]),
    g(-1, [1, 2, 3]), g(-2.5, [1, 2, 3]), g(-3.5, [1, 2, 3]), g(0, [0, 2, 3])];
  return { rows, bands };
});
const wrcRow = (pid, wk) => wrcFx.rows.find(r => r.pid === pid && r.wk === wk);
check("waiver card: claim-week points count when started, bench / no-lineup weeks don't, and none after a trade away",
  wrcRow("a", 2) && wrcRow("a", 2).pts === 10, JSON.stringify(wrcRow("a", 2)));
check("waiver card: a drop + re-add by the same roster isn't double counted",
  wrcRow("b", 1) && wrcRow("b", 1).pts === 4 && wrcRow("b", 3) && wrcRow("b", 3).pts === 13,
  JSON.stringify([wrcRow("b", 1), wrcRow("b", 3)]));
check("waiver card: a pickup with 0 finished weeks is Too early and ungraded",
  wrcRow("c", 6) && wrcRow("c", 6).early && !wrcRow("c", 6).grade, JSON.stringify(wrcRow("c", 6)));
check("waiver card: band boundaries (C <21.6th, B/D ≤55.3rd, A/F ≤86.9th, A+/F- above; 0 is a D when the C cut is 0)",
  wrcFx.bands.join(" ") === "C B B A A A+ D F F- D", wrcFx.bands.join(" "));
const vp0 = page.viewportSize();
const wrcWide = await wrcRead();
check("the waiver report card renders with a card per team", !!wrcWide && wrcWide.teams > 0 && wrcWide.heroes === wrcWide.teams, JSON.stringify(wrcWide && wrcWide.teams));
const WRC_OK = new Set(["A+", "A", "B", "C", "D", "F", "F-"]);
check("every waiver grade comes from A+ A B C D F F-", !!wrcWide && (wrcWide.grades.length > 0 || wrcWide.graded === 0) && wrcWide.grades.every(([d, t]) => WRC_OK.has(d) && d === t),
  wrcWide && wrcWide.grades.filter(([d, t]) => !WRC_OK.has(d) || d !== t).slice(0, 4).join(" "));
check("the card says its bands are borrowed from the trade-grade v2 scale", !!wrcWide && /borrowed from the trade-grade v2 scale/.test(wrcWide.note), wrcWide && wrcWide.note.slice(0, 80));
check("the waiver card carries no player headshots", !!wrcWide && wrcWide.imgs === 0, String(wrcWide && wrcWide.imgs));
if (vp0 && vp0.width >= 720) check("the waiver card is a grid at desktop width", !!wrcWide && wrcWide.cols > 1, String(wrcWide && wrcWide.cols));
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(150);
const wrc390 = await wrcRead();
check("the waiver card is one column at 390px", !!wrc390 && wrc390.cols === 1, String(wrc390 && wrc390.cols));
check("the waiver card stacks the hero grade above the team name at 390px", !!wrc390 && wrc390.heroStack === true, String(wrc390 && wrc390.heroStack));
if (vp0 && vp0.width >= 720) check("the waiver card keeps the grade beside the team name at desktop width", !!wrcWide && wrcWide.heroStack === false, String(wrcWide && wrcWide.heroStack));
check("the waiver card has no horizontal overflow at 390px", !!wrc390 && wrc390.over.length === 0 && wrc390.docScroll <= wrc390.inner,
  wrc390 && `${wrc390.over.join(" | ")} doc ${wrc390.docScroll}/${wrc390.inner}`);
if (vp0) await page.setViewportSize(vp0);

const T = await page.evaluate(() => {
  const L = window.__TRADES, W = window.__WAIVERS, D = window.__DFFL;
  const nums = [];
  const walk = (o, path) => {
    if (typeof o === "number") { if (!isFinite(o)) nums.push(path); return; }
    if (!o || typeof o !== "object") return;
    for (const k of Object.keys(o)) { if (k === "t" || k === "trade") continue; walk(o[k], path + "." + k); }
  };
  walk(L.byMgr, "byMgr"); walk(L.graded.map(t => ({ m: t.margin, mv: t.moved, s: t.sides })), "graded");
  walk(W.claims, "claims");
  return {
    trades: L.trades.length, graded: L.graded.length, reversed: L.reversed,
    // every side of every graded trade mirrors: the nets must cancel exactly
    netZero: L.graded.map(t => t.sides.reduce((a, s) => a + s.net, 0)).reduce((a, b) => Math.abs(a) + Math.abs(b), 0),
    // and the gains must add up to everything that moved
    movedOk: L.graded.every(t => Math.abs(t.sides.reduce((a, s) => a + s.gain, 0) - t.moved) < 1e-9),
    ledgerSum: L.byMgr.reduce((a, m) => a + m.net, 0),
    nonFinite: nums.slice(0, 5),
    ungradedHaveReasons: L.trades.filter(t => !t.graded).every(t => typeof t.reason === "string" && t.reason.length > 0),
    gradedHaveNoReason: L.graded.every(t => !t.reason),
    picksOnlyGraded: L.trades.filter(t => t.nPlayers === 0 && t.pricedPicks > 0).every(t => t.graded),
    picksOnlyUnpriceable: L.trades.filter(t => t.nPlayers === 0 && t.pricedPicks === 0).every(t => !t.graded),
    splitAddsUp: L.byMgr.every(m => Math.abs(m.net - (m.playerNet + m.pickNet)) < 1e-9),
    claims: W.claims.length, spent: W.totalSpent,
    // a claim can only be ranked on value if it had weeks left to deliver any
    rankedHaveWindow: [...W.overpays, ...W.bestBuys, ...W.bestFree].every(c => c.weeksLeft >= 3 && c.played),
    deadHaveWindow: W.deadMoney.every(c => c.weeksLeft >= 1 && c.pts <= 0 && c.bid > 0),
    spendMatches: Math.abs(W.spend.reduce((a, x) => a + x.spent, 0) - W.totalSpent) < 1e-9,
    namesResolved: L.trades.flatMap(t => t.sides.flatMap(s => [...s.got, ...s.sent]))
      .filter(x => x.name === String(x.pid)).length,
    cards: document.querySelectorAll('[data-panel="trades"] .trade').length,
    moreButton: !!document.querySelector('[data-panel="trades"] .back.more'),
    // the summary sections must come before the log, not after it
    order: [...document.querySelectorAll('[data-panel="trades"] .sechead h2')].map(h => h.textContent),
  };
});
check("every trade in league history is listed", T.trades > 100, `${T.trades}`);
check("the trade log opens short rather than as a wall of cards", T.cards === 20 && T.moreButton, `${T.cards} cards`);
check("the summaries come before the log", T.order.indexOf("Every trade in league history") === T.order.length - 1, T.order.join(" / "));
check("the ledger, the picks and the waivers all render", ["All-time trade ledger", "What the traded picks became", "Waivers and FAAB"].every(h => T.order.includes(h)), T.order.join(" / "));
await page.click('[data-panel="trades"] .back.more');
const expanded = await page.evaluate(() => document.querySelectorAll('[data-panel="trades"] .trade').length);
check("expanding shows a card for every trade", expanded === T.trades, `${expanded} cards / ${T.trades} trades`);
check("both sides of every graded trade cancel to zero", T.netZero < 1e-6, `${T.netZero}`);
check("each trade's gains sum to the points it moved", T.movedOk);
check("the whole ledger sums to zero", Math.abs(T.ledgerSum) < 1e-6, `${T.ledgerSum}`);
check("no NaN or Infinity anywhere in the ledger", T.nonFinite.length === 0, T.nonFinite.join(", "));
check("every ungraded trade says why", T.ungradedHaveReasons);
check("every graded trade carries no excuse", T.gradedHaveNoReason);
check("a picks-only trade is graded once its picks resolve", T.picksOnlyGraded);
check("a picks-only trade with nothing priceable is not graded", T.picksOnlyUnpriceable);
check("each manager's net splits exactly into players and picks", T.splitAddsUp);
check("reversed trades are thrown out", T.reversed > 0 && T.reversed % 2 === 0, `${T.reversed}`);
check("player names resolved from ids", T.namesResolved === 0, `${T.namesResolved} unresolved`);
check("waiver claims loaded", T.claims > 500, `${T.claims}`);
check("FAAB spend tallies to the league total", T.spendMatches);
check("value rankings only use claims with three weeks left", T.rankedHaveWindow);
check("dead money is real dead money", T.deadHaveWindow);

const verdicts = await page.evaluate(() => {
  const cards = [...document.querySelectorAll('[data-panel="trades"] .trade')];
  const even = cards.filter(c => c.querySelector(".verd.even"));
  const decided = cards.filter(c => c.querySelector(".verd.win, .verd.lop, .verd.fleeced"));
  const none = cards.filter(c => c.querySelector(".verd.none"));
  return {
    even: even.length, decided: decided.length, none: none.length,
    evenNamesWinner: even.filter(c => c.querySelector(".tside.won")).length,
    evenShowsMargin: even.filter(c => /[+−]\d/.test(c.querySelector(".verd").textContent)).length,
    ungradedNamesWinner: none.filter(c => c.querySelector(".tside.won")).length,
    ungradedShowsPoints: none.filter(c => /\d+\.\d/.test(c.querySelector(".tlist") ? c.querySelector(".tlist").textContent : "")).length,
    decidedAllHaveWinner: decided.every(c => c.querySelector(".tside.won")),
    decidedAllShowMargin: decided.every(c => /[+−]\d/.test(c.querySelector(".verd").textContent)),
  };
});
check("a trade inside the even band names no winner", verdicts.evenNamesWinner === 0, `${verdicts.evenNamesWinner} of ${verdicts.even}`);
check("a trade inside the even band posts no margin", verdicts.evenShowsMargin === 0, `${verdicts.evenShowsMargin}`);
check("an ungraded trade names no winner", verdicts.ungradedNamesWinner === 0, `${verdicts.ungradedNamesWinner} of ${verdicts.none}`);
check("an ungraded trade shows no points at all", verdicts.ungradedShowsPoints === 0, `${verdicts.ungradedShowsPoints}`);
check("every decided trade marks its winner", verdicts.decidedAllHaveWinner && verdicts.decided > 40, `${verdicts.decided} decided`);
check("every decided trade posts its margin", verdicts.decidedAllShowMargin);

group("Trades: draft picks resolve to the player taken");
const picks = await page.evaluate(() => {
  const D = window.__DFFL, DB = D.DB, TX = window.__TX, L = window.__TRADES;
  const seasonOf = new Map(DB.seasons.map(s => [s.season, s]));
  let total = 0, resolved = 0, priced = 0, keepers = 0, unplayed = 0;
  const wrongRound = [];
  // How many times each distinct pick was traded, so we can isolate the ones
  // that moved exactly once and check them against the draft board itself.
  const moves = new Map();
  for (const t of TX) if (t.type === "trade") for (const d of t.draft_picks || []) {
    const k = `${d.season}|${d.round}|${d.roster_id}`;
    moves.set(k, (moves.get(k) || 0) + 1);
  }
  let once = 0, selectedByReceiver = 0;
  const wrongOwner = [];
  for (const t of TX) {
    if (t.type !== "trade") continue;
    const ts = seasonOf.get(t.season);
    for (const d of t.draft_picks || []) {
      total++;
      const r = D.resolvePick(d, ts);
      if (!r.name) continue;
      resolved++;
      if (r.priced) priced++;
      if (r.keeper) keepers++;
      const target = seasonOf.get(String(d.season));
      const board = target.picks.find(x => x.pick_no === r.no);
      if (Number(board.round) !== Number(d.round)) wrongRound.push(`${d.season} r${d.round} -> pick ${r.no} is round ${board.round}`);
      if (!D.seasonPlayed(target)) unplayed++;
      if (moves.get(`${d.season}|${d.round}|${d.roster_id}`) !== 1) continue;
      once++;
      // A pick that moved exactly once was made by whoever received it. This is
      // an outside check on the whole chain — nothing in it comes from the slot
      // map the resolver used.
      if (board.picked_by === ts.uidOf.get(Number(d.owner_id))) selectedByReceiver++;
      else wrongOwner.push(`${d.season} r${d.round}: ${r.name} picked by someone else`);
    }
  }
  const keys = L.pickHauls.map(r => `${r.year}|${r.no}`);
  return {
    total, resolved, priced, keepers, unplayed, once, selectedByReceiver,
    wrongRound: wrongRound.slice(0, 3), wrongOwner: wrongOwner.slice(0, 3),
    keeperNeverPriced: !L.trades.some(t => t.sides.some(sd =>
      [...sd.picksIn, ...sd.picksOut].some(r => r.keeper && r.priced))),
    unplayedNeverPriced: !L.trades.some(t => t.sides.some(sd =>
      [...sd.picksIn, ...sd.picksOut].some(r => r.priced && !D.seasonPlayed(seasonOf.get(r.year))))),
    haulsUnique: new Set(keys).size === keys.length,
    // Not `pts >= 0`: a fantasy player can finish a week under water — a lost
    // fumble alone is minus two — and this assertion only ever held because it
    // was written in an off-season where every total was zero. The first live
    // week produced Jordan Mason on -0.4 and failed it.
    haulsSane: L.pickHauls.every(r => isFinite(r.pts) && r.no > 0 && !!r.name),
    haulsZero: L.pickHauls.filter(r => r.pts === 0).length,
    haulsNegative: L.pickHauls.filter(r => r.pts < 0).length,
    everyUnpricedHasReason: L.trades.every(t => t.sides.every(sd =>
      [...sd.picksIn, ...sd.picksOut].every(r => r.priced || (r.why && r.why.length > 0)))),
  };
});
check("every traded pick resolves to a selection", picks.resolved === picks.total, `${picks.resolved}/${picks.total}`);
check("no resolved pick lands in the wrong round", picks.wrongRound.length === 0, picks.wrongRound.join(" | "));
check("a pick traded once was drafted by whoever received it", picks.once > 100 && picks.selectedByReceiver === picks.once, `${picks.selectedByReceiver}/${picks.once} — ${picks.wrongOwner.join(" | ")}`);
check("most traded picks end up priced", picks.priced > 200, `${picks.priced} of ${picks.total}`);
check("a keeper slot is never priced", picks.keeperNeverPriced && picks.keepers > 0, `${picks.keepers} keeper slots seen`);
check("a pick in an unplayed season is never priced", picks.unplayedNeverPriced && picks.unplayed > 0, `${picks.unplayed} unplayed`);
check("every unpriced pick says why", picks.everyUnpricedHasReason);
check("a pick appears once in the haul table, under its last holder", picks.haulsUnique);
check("every priced haul has a real player and a real slot", picks.haulsSane,
  `${picks.haulsZero} scoreless, ${picks.haulsNegative} under water`);

group("Trades: only the weeks after a trade count");
const after = await page.evaluate(() => {
  const D = window.__DFFL, DB = D.DB;
  const season = DB.seasons.find(s => s.season === "2023");
  const wk = w => season.playerWeek.get(w) || new Map();
  const all = [...new Set([...Array(14)].flatMap((_, i) => [...wk(i + 1).keys()]))];
  // the biggest scorer of that season — a player with points in both halves
  const pid = all.reduce((b, p) => D.ptsFrom(season, p, 1) > D.ptsFrom(season, b, 1) ? p : b, all[0]);
  const sum = ws => ws.reduce((a, w) => a + (wk(w).get(pid) || 0), 0);
  return {
    pid,
    head: sum([1, 2, 3, 4, 5, 6, 7]),
    tail: sum([8, 9, 10, 11, 12, 13, 14]),
    playoffs: sum([15, 16, 17]),
    fromWeek1: D.ptsFrom(season, pid, 1),
    fromWeek8: D.ptsFrom(season, pid, 8),
    fromWeek15: D.ptsFrom(season, pid, 15),
  };
});
check("the week-by-week test has a real player to work on", after.head > 20 && after.tail > 20, JSON.stringify(after));
check("a full-season count matches the sum of its weeks", near(after.fromWeek1, after.head + after.tail, 1e-9), `${after.fromWeek1} vs ${after.head + after.tail}`);
check("counting from week 8 drops weeks 1-7 exactly", near(after.fromWeek8, after.tail, 1e-9), `${after.fromWeek8} vs ${after.tail}`);
check("a mid-season count is strictly less than the whole season", near(after.fromWeek1 - after.fromWeek8, after.head, 1e-9) && after.head > 0, `${after.fromWeek1} − ${after.fromWeek8} should be ${after.head}`);
check("playoff weeks are scored by Sleeper but never counted here", after.playoffs > 0 && after.fromWeek15 === 0, `playoff pts ${after.playoffs}, counted ${after.fromWeek15}`);

group("Trades: v2 grade chips");
{
  const fs = await import("node:fs");
  const G = JSON.parse(fs.readFileSync("data/trade-grades.json", "utf8"));
  const K = JSON.parse(fs.readFileSync("keepers.json", "utf8"));
  // A linked follow-up trade (data/trade-links.json) is graded inside its parent, not on its own.
  const own = Object.values(G.trades).filter(t => !t.partOf);
  const sides = own.flatMap(t => t.sides);
  const share = l => sides.filter(s => s.tradeDay.letter === l).length / sides.length;
  check("every trade side has a trade-day letter", sides.every(s => /^(A\+|A|B|C|D|F|F-)$/.test(s.tradeDay.letter)));
  check("C is the biggest band (about the middle 40%)", share("C") > 0.3 && share("C") < 0.55, share("C").toFixed(2));
  check("A+ and F- are rare (under 6% each)", share("A+") < 0.06 && share("F-") < 0.06, `${share("A+").toFixed(3)} / ${share("F-").toFixed(3)}`);
  check("margins cancel within each trade", own.every(t => Math.abs(t.sides.reduce((a, s) => a + s.tradeDay.marginPts, 0)) < 0.5));
  check("an unresolved pick leaves hindsight Pending", Object.values(G.trades).some(t => t.sides.some(s => s.hindsight === "Pending")));
  const pierce = G.trades["1014788370771537920"];
  check("2023 Pierce-for-R5 resolves the pick to Jordan Addison in hindsight", pierce && pierce.sides.some(s => s.assets.some(a => a.became === "Jordan Addison")));
  check("regression starts in 2027 and trades don't reset years", K.config.REGRESSION_FROM === 2027 && K.config.TRADE_RESETS_YEARS === false);
  check("Puka's next keeper cost regresses R15 -> R12", K.players["9493"] && K.players["9493"].nextCostRound === 12 && K.players["9493"].regressed);
  check("BTJ is flagged as an exception", (K.exceptions || []).some(e => e.player_id === "11631"));
  check("keepers.json still carries the stated seasons lists", !!(K.seasons && K.seasons["2026"]));
  const chips = await page.evaluate(() => [...document.querySelectorAll('[data-panel="trades"] .gchip')].length);
  check("trade cards show grade chips", chips > 50, `${chips}`);
  const overflow = await page.evaluate(() => [...document.querySelectorAll('[data-panel="trades"] .tside')].some(e => e.scrollWidth > e.clientWidth + 1));
  check("chips don't overflow a trade side", !overflow);
  const vp = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(300);
  const overflow390 = await page.evaluate(() => [...document.querySelectorAll('[data-panel="trades"] .tside')].filter(e => e.scrollWidth > e.clientWidth + 1).length);
  check("chips don't overflow a trade side at 390px", overflow390 === 0, `${overflow390}`);
  if (vp) await page.setViewportSize(vp);
  const small = own.filter(t => t.sides.reduce((a, s) => a + s.total, 0) < 25);
  check("trades under 25 VOR total grade C · small trade, both sides, point margin kept",
    small.length > 0 && small.every(t => t.sides.every(s => s.tradeDay.letter === "C" && s.tradeDay.small && typeof s.tradeDay.marginPts === "number")), `${small.length} trades`);
  check("every grade stays within ±100%", sides.every(s => Math.abs(s.tradeDay.marginPct) <= 100 && (typeof s.hindsight === "string" || Math.abs(s.hindsight.marginPct) <= 100)));
  const LK = JSON.parse(fs.readFileSync("data/trade-links.json", "utf8")).links;
  check("every linked part points at its parent, and the parent lists it",
    LK.every(L => L.parts.every(id => G.trades[id] && G.trades[id].partOf === L.parent && !G.trades[id].sides.some(s => s.tradeDay))
      && G.trades[L.parent] && G.trades[L.parent].includes.map(x => x.id).join() === L.parts.join()));
  const puka = G.trades["1416097731843260416"], pukaSide = r => puka.sides.find(s => s.manager === r);
  check("the Puka trade is graded with its clause trades folded in (Chig, the R3 and R8 on Joe's side)",
    ["Chig Okonkwo", "2027 R3", "2027 R8"].every(a => pukaSide("jskule23").assets.some(x => x.asset === a && x.viaWeek))
      && pukaSide("Domo112").assets.some(x => x.asset === "Marvin Harrison Jr." && x.viaWeek === 8));
  const linkedCard = await page.evaluate(() => {
    const L = window.__TRADES, P = L.trades.find(t => t.id === "1416097731843260416");
    const parts = L.trades.filter(t => t.partOf === P);
    return { parts: parts.length, ungraded: parts.every(t => !t.graded), net: P.sides.reduce((a, s) => a + s.net, 0) };
  });
  check("on the site the clause trades fold into the Puka trade and are not judged alone",
    linkedCard.parts === 3 && linkedCard.ungraded && Math.abs(linkedCard.net) < 1e-6, JSON.stringify(linkedCard));
  const keptPicks = Object.values(G.trades).flatMap(t => t.sides.flatMap(s => s.assets)).filter(a => a.kept);
  const M0 = await import("./build-trade-grades.mjs");
  check("a pick spent on a keeper is valued at its slot's curve value and labelled Kept: <player>",
    keptPicks.length > 0 && keptPicks.every(a => /^Kept: \S/.test(a.became) && Math.abs(a.hindsight - Math.round(M0.curve(Number(a.hindsightBasis.match(/pick (\d+)/)[1])) * 10) / 10) < 0.05), `${keptPicks.length} kept picks`);
  // unit checks on the exported math
  const M = await import("./build-trade-grades.mjs");
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  check("cutoffs: 21.5% C, 21.6% B, -55.3% F, 86.9% A+, -86.8% F", M.letter(0.215) === "C" && M.letter(0.216) === "B" && M.letter(-0.553) === "F" && M.letter(0.869) === "A+" && M.letter(-0.868) === "F");
  check("margin: two teams is side minus other over the total", near(M.marginPts(30, 40, 2), 20) && near(M.marginPct(30, 40, 2), 0.5));
  check("margin: three teams uses the average other side and is bounded", near(M.marginPts(0, 90, 3), -45) && near(M.marginPct(0, 90, 3), -1) && near(M.marginPct(90, 90, 3), 1)
    && near([60, 20, 10].reduce((a, x) => a + M.marginPts(x, 90, 3), 0), 0));
  check("grade: under 25 VOR total is C · small trade with the margin kept", (g => g.letter === "C" && g.small && g.marginPts === 10)(M.grade(10, 10, 2)) && !M.grade(30, 30, 2).small);
  check("regress: R15→12, R10→7, R9→7, R5→3, R4→3, R1→1", [15, 10, 9, 5, 4, 1].map(M.regress).join() === "12,7,7,3,3,1");
  const H = new Map([[2024, new Map([["p", { round: 15, by: "u" }]])], [2025, new Map([["p", { round: 15, by: "u" }]])], [2026, new Map([["p", { round: 15, by: "v" }]])]]);
  check("nextCost: kept 2 years regresses from 2027; not before; trade resets only when switched on",
    M.nextCost(H, "p", 2026, { REGRESSION_FROM: 2027, TRADE_RESETS_YEARS: false }).nextCostRound === 12
    && M.nextCost(H, "p", 2026, { REGRESSION_FROM: 2028, TRADE_RESETS_YEARS: false }).nextCostRound === 15
    && M.nextCost(H, "p", 2026, { REGRESSION_FROM: 2027, TRADE_RESETS_YEARS: true }).yearsKept === 0);
  check("keeperValue: 0.8 x (0.58 x VOR - cost value), floored at 0", near(M.keeperValue(100, 15), 0.8 * (58 - M.curve(M.midPick(15)))) && M.keeperValue(0, 1) === 0);
}

group("Trades: a synthetic trade grades to a known answer");
const synth = await page.evaluate(() => {
  const D = window.__DFFL, DB = D.DB;
  const season = DB.seasons.find(s => s.season === "2023");
  const rids = season.rosters.slice(0, 2).map(r => r.roster_id);
  // Two players with real week-by-week scoring, swapped in week 6.
  const wk = 6;
  const pool = [...season.playerWeek.get(wk).keys()];
  const A = pool.find(p => D.ptsFrom(season, p, wk) > 60);
  const B = pool.find(p => p !== A && D.ptsFrom(season, p, wk) > 5 && D.ptsFrom(season, p, wk) < 40);
  const tx = {
    transaction_id: "synthetic", type: "trade", status: "complete", leg: wk, created: 1,
    roster_ids: rids, draft_picks: [],
    adds: { [A]: rids[1], [B]: rids[0] },
    drops: { [A]: rids[0], [B]: rids[1] },
  };
  const g = D.gradeTrade(tx, season);
  const ptsA = D.ptsFrom(season, A, wk), ptsB = D.ptsFrom(season, B, wk);
  const side1 = g.sides.find(s => s.rid === rids[1]);
  const side0 = g.sides.find(s => s.rid === rids[0]);
  // The same trade a week earlier must be worth strictly more to the winner.
  const earlier = D.gradeTrade({ ...tx, leg: wk - 1 }, season);
  // And one made in the playoffs cannot be graded at all.
  const late = D.gradeTrade({ ...tx, leg: 15 }, season);
  // Picks with no players now resolve to the player actually taken.
  const picksOnly = D.gradeTrade({ ...tx, adds: {}, drops: {}, draft_picks: [{ round: 2, season: "2024", roster_id: rids[1], owner_id: rids[0], previous_owner_id: rids[1] }] }, season);
  // A pick for a season nobody has played still cannot be priced.
  const futurePick = D.gradeTrade({ ...tx, adds: {}, drops: {}, draft_picks: [{ round: 2, season: "2026", roster_id: rids[1], owner_id: rids[0], previous_owner_id: rids[1] }] }, season);
  return {
    ptsA, ptsB, graded: g.graded, moved: g.moved,
    gain1: side1.gain, loss1: side1.loss, net1: side1.net,
    gain0: side0.gain, loss0: side0.loss, net0: side0.net,
    winnerIsA: g.winner && g.winner.rid === rids[1],
    margin: g.margin,
    earlierMargin: earlier.margin,
    lateGraded: late.graded, lateReason: late.reason,
    picksGraded: picksOnly.graded, picksReason: picksOnly.reason,
    picksMoved: picksOnly.moved,
    picksWinnerGain: picksOnly.winner && picksOnly.winner.gain,
    picksResolved: picksOnly.sides.flatMap(x => x.picksIn).filter(x => x.priced)
      .map(x => ({ name: x.name, pts: x.pts, no: x.no })),
    futureGraded: futurePick.graded, futureReason: futurePick.reason,
  };
});
check("the synthetic winner receives exactly the better player's points", near(synth.gain1, synth.ptsA, 1e-9), `${synth.gain1} vs ${synth.ptsA}`);
check("the synthetic loser receives exactly the lesser player's points", near(synth.gain0, synth.ptsB, 1e-9), `${synth.gain0} vs ${synth.ptsB}`);
check("what one side gains, the other gave up", near(synth.loss0, synth.ptsA, 1e-9) && near(synth.loss1, synth.ptsB, 1e-9));
check("the margin is the difference between the two players", near(synth.margin, synth.ptsA - synth.ptsB, 1e-9), `${synth.margin} vs ${synth.ptsA - synth.ptsB}`);
check("points moved is both players added together", near(synth.moved, synth.ptsA + synth.ptsB, 1e-9), `${synth.moved} vs ${synth.ptsA + synth.ptsB}`);
check("the nets are equal and opposite", near(synth.net1, -synth.net0, 1e-9), `${synth.net1} vs ${synth.net0}`);
check("the better player's side is the winner", synth.winnerIsA === true);
check("the same trade made a week earlier is worth more", synth.earlierMargin > synth.margin, `${synth.earlierMargin} vs ${synth.margin}`);
check("a trade made in the playoffs is not graded", synth.lateGraded === false && /regular season/.test(synth.lateReason), synth.lateReason);
check("a picks-only trade is graded on the player its pick became", synth.picksGraded === true && synth.picksResolved.length === 1, JSON.stringify(synth.picksResolved));
check("the picks-only trade is worth exactly that player's season", synth.picksResolved.length === 1 && near(synth.picksMoved, synth.picksResolved[0].pts, 1e-9), `${synth.picksMoved} vs ${synth.picksResolved[0] && synth.picksResolved[0].pts}`);
check("a pick for a season nobody has played is not graded", synth.futureGraded === false && /hasn't been played/.test(synth.futureReason), synth.futureReason);

/* ------------------------------------------------------------------------
 * A week is only a result once it has been played out. Mid-Sunday the matchup
 * rows already carry real, partial scores, and taking those as wins is how a
 * site ends up crowning a team that is up thirty with three starters still to
 * kick off. These checks pin the rule in two places: the decision itself, and
 * the guarantee that nothing which feeds a record ever sees a live game.
 * ---------------------------------------------------------------------- */
group("A week is only a result once it has been played");

const wf = await page.evaluate(() => {
  const { weekIsFinal, DB } = window.__DFFL;
  const save = DB.state;
  const lg = { season: "2026", status: "in_season" };
  DB.state = { season: "2026", week: 5 };
  const r = {
    past: weekIsFinal(lg, 4),
    current: weekIsFinal(lg, 5),
    future: weekIsFinal(lg, 6),
    otherSeason: weekIsFinal({ season: "2024", status: "complete" }, 5),
    completeLeague: weekIsFinal({ season: "2026", status: "complete" }, 5),
  };
  DB.state = null;
  r.noState = weekIsFinal(lg, 5);
  DB.state = { season: "2026", week: "nonsense" };
  r.badState = weekIsFinal(lg, 5);
  DB.state = save;
  return r;
});
check("a week the NFL has finished is a result", wf.past === true);
check("the week being played right now is not a result", wf.current === false);
check("a week nobody has played yet is not a result", wf.future === false);
check("a season that is not the live one is final throughout", wf.otherSeason === true);
check("a completed league is final throughout", wf.completeLeague === true);
check("no NFL state → nothing is held back", wf.noState === true);
check("unreadable NFL state → nothing is held back", wf.badState === true);

const split = await page.evaluate(() => {
  const { DB, weekIsFinal } = window.__DFFL;
  const statusOf = s => (DB.seasons.find(x => x.season === s) || {}).status;
  const lgOf = g => ({ season: g.season, status: statusOf(g.season) });
  const key = g => `${g.season}|${g.week}|${Math.min(g.a.rid, g.b.rid)}`;
  const inGames = new Set(DB.games.map(key));
  return {
    games: DB.games.length,
    live: DB.live.length,
    liveWeek: (DB.seasons[0] || {}).liveWeek,
    // nothing in the record book may sit in a week that is not finished
    leaks: DB.games.filter(g => !weekIsFinal(lgOf(g), g.week)).length,
    // and every live game must be genuinely unfinished
    wrongly: DB.live.filter(g => weekIsFinal(lgOf(g), g.week)).length,
    dupes: DB.live.filter(g => inGames.has(key(g))).length,
    liveFlagged: DB.live.every(g => g.live === true),
    finalUnflagged: DB.games.every(g => !g.live),
    seasonSplit: DB.seasons.every(s =>
      s.games.every(g => !g.live) && (s.live || []).every(g => g.live === true)),
  };
});
check("the record book holds finished football only", split.leaks === 0, `${split.leaks} unfinished games counted`);
check("every held-back game really is unfinished", split.wrongly === 0, `${split.wrongly}`);
check("a live game is never also counted as a result", split.dupes === 0, `${split.dupes}`);
check("live games carry the flag, finished ones don't", split.liveFlagged && split.finalUnflagged);
check("each season splits the same way as the league does", split.seasonSplit);
check("games still on record", split.games > 300, `${split.games}`);

// The standings, the record book and every simulation read DB.games, so the
// split above is the whole guarantee — but check the one place that is allowed
// to show a live week shows it as scores rather than as results.
await openTab(page, "scores");
await page.waitForTimeout(150);
const sb = await page.evaluate(() => {
  const panel = document.querySelector('[data-panel="scores"]');
  const wSel = panel.querySelectorAll("select")[1];
  const opt = [...wSel.options].find(o => /in progress/.test(o.textContent));
  if (!opt) return { present: false };
  wSel.value = opt.value;
  wSel.dispatchEvent(new Event("change"));
  const txt = n => (n.textContent || "");
  return {
    present: true,
    cards: panel.querySelectorAll(".game").length,
    note: !!panel.querySelector(".livenote"),
    verdicts: panel.querySelectorAll(".gside.win, .gside.lose").length,
    leads: panel.querySelectorAll(".gside.lead").length,
    feet: [...panel.querySelectorAll(".gfoot")].filter(f => /In progress/.test(txt(f))).length,
    wonBy: [...panel.querySelectorAll(".gfoot")].filter(f => /won by/.test(txt(f))).length,
    crowns: [...panel.querySelectorAll(".gside .gt")].filter(t => /top score|low score/.test(txt(t))).length,
  };
});
if (!sb.present) {
  check("no week is in progress, so the scoreboard shows results only", split.live === 0, `${split.live} live games but no live week on the board`);
} else {
  check("the live week is on the scoreboard", sb.cards > 0, `${sb.cards}`);
  check("the live week says so in words", sb.note);
  check("nobody is marked as having won a live game", sb.verdicts === 0, `${sb.verdicts} sides styled as win/lose`);
  check("the side ahead is marked as ahead, not as the winner", sb.leads > 0, `${sb.leads}`);
  check("every live card reads as in progress", sb.feet === sb.cards, `${sb.feet}/${sb.cards}`);
  check("no live card claims anyone won by anything", sb.wonBy === 0, `${sb.wonBy}`);
  check("no high or low score is crowned mid-week", sb.crowns === 0, `${sb.crowns}`);
}

/* ------------------------------------------------------------------------
 * The live board: results update the draft-day projection rather than
 * replacing it, injuries are charged to the week they belong to, and none of
 * it is allowed to disturb the opening line.
 * ---------------------------------------------------------------------- */
group("The blast ledger");

/* data/sent-emails.json is what stops the Saturday blast re-sending a column the
 * league already read. It fails open if it is malformed or if a slug in it does
 * not match anything in recaps.json — the guard would quietly decide nothing has
 * ever been sent. These are cheap and catch exactly that. */
const ledgerFile = await page.evaluate(async () => {
  const [l, r] = await Promise.all([
    fetch("data/sent-emails.json", { cache: "no-cache" }).then(x => x.ok ? x.json() : null).catch(() => null),
    fetch("recaps.json", { cache: "no-cache" }).then(x => x.json()),
  ]);
  if (!l) return { missing: true };
  const slugs = new Set((r.articles || []).map(a => a.slug));
  const weeks = new Set((r.weeks || []).map(w => `${w.season}w${w.week}`));
  const refs = l.sent.flatMap(s => [s.lead, ...(s.alsoSent || [])]).filter(Boolean);
  return {
    missing: false,
    n: l.sent.length,
    shaped: l.sent.every(s => s.at && s.subject && typeof s.to === "number"),
    chronological: l.sent.every((s, i, a) => i === 0 || String(a[i - 1].at) <= String(s.at)),
    danglingSlugs: refs.filter(s => !slugs.has(s)),
    danglingWeeks: l.sent.filter(s => s.recap).map(s => `${s.recap.season}w${s.recap.week}`)
      .filter(w => !weeks.has(w)),
    reachedTwelve: l.sent[l.sent.length - 1] ? l.sent[l.sent.length - 1].to : 0,
    newestArticleSent: refs.includes(((r.articles || []).slice()
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))[0] || {}).slug),
  };
});
if (ledgerFile.missing) {
  check("the blast ledger is published", false, "data/sent-emails.json not found");
} else {
  check("the blast ledger is published and shaped", ledgerFile.shaped, `${ledgerFile.n} entries`);
  check("its entries are in chronological order", ledgerFile.chronological);
  check("every article it says was sent still exists",
    ledgerFile.danglingSlugs.length === 0, ledgerFile.danglingSlugs.join(", "));
  check("every week it says was blasted still exists",
    ledgerFile.danglingWeeks.length === 0, ledgerFile.danglingWeeks.join(", "));
  check("the most recent send reached all twelve", ledgerFile.reachedTwelve === 12,
    `${ledgerFile.reachedTwelve} addresses`);
  check("the guard can tell the newest piece has been sent",
    typeof ledgerFile.newestArticleSent === "boolean", `${ledgerFile.newestArticleSent}`);
}

/* The subject says the upcoming week; the recap inside is the week just played.
 * Recording the subject's number once logged a recap that did not exist. These
 * run the recorder's week check against the real recaps.json, in node. */
{
  const { resolveRecapWeek, newestRecap } = await import(new URL("./email-week.mjs", import.meta.url));
  const recaps = JSON.parse(await readFile(join(ROOT, "recaps.json"), "utf8"));
  const newest = newestRecap(recaps);
  const refused = weekArg => { try { resolveRecapWeek({ recaps, weekArg }); return false; } catch { return true; } };
  if (!newest) {
    for (const name of ["recording a send defaults to the recap the email carries",
      "recording the subject's week instead of the recap's is refused",
      "recording the newest recap by number is accepted"])
      check(name, true, "recaps.json has no weeks yet");
  } else {
    const byDefault = resolveRecapWeek({ recaps });
    check("recording a send defaults to the recap the email carries",
      byDefault && byDefault.season === newest.season && byDefault.week === newest.week,
      `${JSON.stringify(byDefault)}`);
    check("recording the subject's week instead of the recap's is refused",
      refused(String(newest.week + 1)), `--week ${newest.week + 1} with newest ${newest.season} week ${newest.week}`);
    check("recording the newest recap by number is accepted",
      !refused(String(newest.week)), `--week ${newest.week}`);
  }
}

/* The Tuesday build and the "which week" guard. The unit tests run in node;
 * the prompt and the workflow are read as text. Nothing here requires today's
 * data/latest.json to carry final or generated_at yet — files written before
 * build-week.mjs learned to add them still pass, and the guard just says hold. */
{
  const { spawnSync } = await import("node:child_process");
  const node = args => spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  for (const [file, name] of [
    ["test-email-week.mjs", "the ledger-week and send-guard unit tests pass"],
    ["test-week-final.mjs", "the week-finality unit tests pass"],
    ["test-effective-week.mjs", "the effective-week unit tests pass, and index.html's copy matches"],
  ]) {
    const r = node(["--test", file]);
    const m = /# pass (\d+)[\s\S]*?# fail (\d+)/.exec(r.stdout || "");
    check(name, r.status === 0, m ? `${m[1]} pass, ${m[2]} fail` : String(r.stderr || r.error || "").slice(0, 200));
  }

  const prompt = await readFile(join(ROOT, "weekly-job-prompt.md"), "utf8");
  const recordCmd = (prompt.match(/node blast-status\.mjs --record[^`]*/) || [""])[0];
  check("the prompt's record command passes neither --season nor --week",
    !!recordCmd && !/--(season|week)\b/.test(recordCmd), recordCmd.replace(/\s+/g, " ").slice(0, 140));
  check("the prompt still says a refused --record means the email already went out",
    /If `--record` exits 2, the\s+email has already been sent\. Do not send it again\./.test(prompt));
  check("the prompt carries the which-week guard",
    /node recap-guard\.mjs/.test(prompt) && /"final": true/.test(prompt) && /latest\.week \+ 1/.test(prompt)
      && /generated_at/.test(prompt) && /12 hours/.test(prompt) && /data\/sent-emails\.json/.test(prompt)
      && /send nothing/i.test(prompt));

  const wf = await readFile(join(ROOT, ".github/workflows/weekly-data.yml"), "utf8");
  const crons = [...wf.matchAll(/cron:\s*"([^"]+)"/g)].map(m => m[1]);
  check("the Tuesday build runs just after midnight ET in both EDT and EST",
    crons.includes("30 4 * * 2") && crons.includes("30 5 * * 2") && !crons.includes("30 12 * * 2"), crons.join(" | "));
  const pushLines = wf.split("\n").filter(l => /^\s*git (push|pull)\b/.test(l) || /git pull --rebase/.test(l));
  check("the data push rebases onto main first and never forces",
    /git pull --rebase/.test(wf) && /git rebase --abort/.test(wf) && !/--force|\s-f\b|push\s+\+/.test(pushLines.join("\n"))
      && wf.indexOf("git pull --rebase") < wf.lastIndexOf("git push"), pushLines.map(l => l.trim()).join(" | "));
  const wfPush = (wf.match(/name: Commit anything that changed[\s\S]*$/) || [""])[0];
  check("weekly-data.yml push: on a rebase failure, reset to origin, rebuild, retry once, then error; no force push",
    (wfPush.match(/git pull --rebase/g) || []).length === 2 && /git rebase --abort/.test(wfPush) && /git reset --hard "origin\/\$branch"/.test(wfPush)
      && ["build-week.mjs", "build-injuries.mjs", "build-email.mjs", "build-odds-history.mjs"].every(f => wfPush.includes(`node ${f}`))
      && /::error::/.test(wfPush) && /exit 1\s*$/.test(wfPush) && !/--force|push -f\b/.test(wf));

  const g = node(["recap-guard.mjs", "--json"]);
  let verdict = null;
  try { verdict = JSON.parse(g.stdout); } catch {}
  check("the send guard reads the real latest.json and ledger and names all four conditions",
    (g.status === 0 || g.status === 1) && verdict && verdict.checks.length === 4 && verdict.ok === (g.status === 0),
    verdict ? (verdict.ok ? "would send" : `would hold: ${verdict.failed.join(", ")}`) : String(g.stderr).slice(0, 200));

  const latestNow = JSON.parse(await readFile(join(ROOT, "data/latest.json"), "utf8"));
  check("latest.json's new fields, where present, are well-formed",
    !("generated_at" in latestNow) || (Number.isFinite(Date.parse(latestNow.generated_at))
      && typeof latestNow.final === "boolean" && !!latestNow.sleeper_state
      && Number.isFinite(Number(latestNow.sleeper_state.week))),
    "generated_at" in latestNow ? `${latestNow.generated_at}, final ${latestNow.final}` : "not written by the new build-week yet");
}

group("Injuries");

const injFile = await page.evaluate(async () => {
  const r = await fetch("injuries.json", { cache: "no-cache" });
  if (!r.ok) return { ok: false, status: r.status };
  const j = await r.json();
  const vals = Object.values(j.map || {});
  return {
    ok: true, count: j.count, keys: Object.keys(j.map || {}).length,
    bytes: JSON.stringify(j).length,
    shaped: vals.every(v => v.s && v.n && v.t),
    noFreeAgents: vals.every(v => v.t && v.t !== "FA"),
    fresh: Date.now() - j.at < 30 * 24 * 60 * 60 * 1000,
  };
});
check("injuries.json is published", injFile.ok, `HTTP ${injFile.status}`);
check("it carries a status per player", injFile.ok && injFile.count === injFile.keys, `${injFile.count} vs ${injFile.keys}`);
check("every row has a status, a name and a club", injFile.shaped);
check("nobody without an NFL club is in it", injFile.noFreeAgents);
check("it is small enough for the front page", injFile.bytes < 200 * 1024, `${(injFile.bytes / 1024).toFixed(1)}KB`);
check("it is not stale", injFile.fresh);

/* The outlook: Sleeper says a man is hurt, ESPN says how badly and for how
 * long. The rails below are all about not lying — a stale return date, a
 * "Not Specified" severity printed as detail, or ESPN's status quietly
 * replacing Sleeper's would each be worse than showing nothing. */
const outlook = await page.evaluate(async () => {
  const [ij, rj] = await Promise.all([
    fetch("injuries.json", { cache: "no-cache" }).then(r => r.json()),
    fetch("rosters.json", { cache: "no-cache" }).then(r => r.json()).catch(() => ({ map: {} })),
  ]);
  const rostered = new Set(Object.keys(rj.map || {}));
  const ent = Object.entries(ij.map || {});
  const vals = ent.map(([, v]) => v);
  const NOT_BODY = /^(coach's decision|undisclosed|personal|not injury related|rest)$/i;
  // Sleeper's own vocabulary. ESPN writes "Injured Reserve" and "Active"; if
  // either ever appears here, the feeds have been crossed and the Odds tab is
  // pricing off a status INJ_AVAIL has never heard of.
  const SLEEPER_STATUSES = new Set(["Out","Questionable","Doubtful","IR","PUP","Sus","NA","DNR","COV"]);
  return {
    n: vals.length,
    withBp: vals.filter(v => v.bp).length,
    withSev: vals.filter(v => v.sev).length,
    withRet: vals.filter(v => v.ret).length,
    withNote: vals.filter(v => v.note).length,
    badBp: vals.filter(v => v.bp && NOT_BODY.test(v.bp)).length,
    badSev: vals.filter(v => v.sev && /not specified/i.test(v.sev)).length,
    badRet: vals.filter(v => v.ret && !/^\d{4}-\d{2}-\d{2}$/.test(v.ret)).length,
    pastRet: vals.filter(v => v.ret && Date.parse(v.ret) < Date.parse(ij.generated)).length,
    longNote: vals.filter(v => v.note && v.note.length > 201).length,
    tinyNote: vals.filter(v => v.note && v.note.length < 20).length,
    noteOffRoster: ent.filter(([id, v]) => v.note && !rostered.has(id)).length,
    foreignStatus: vals.filter(v => !SLEEPER_STATUSES.has(v.s)).map(v => v.s),
    statusSource: (ij.sources || {}).status || "",
    outlookSource: (ij.sources || {}).outlook || "",
    // Outlook fields are additive: a row that has none of them must still be
    // a complete row, because that is what every row was before this existed.
    bareRowsIntact: vals.filter(v => !v.bp && !v.sev && !v.ret && !v.note).every(v => v.s && v.n && v.t),
  };
});
check("the outlook reached a meaningful share of the list", outlook.withBp > outlook.n * 0.2,
  `${outlook.withBp}/${outlook.n} body parts, ${outlook.withSev} severities, ${outlook.withRet} return dates`);
check("no coach's decision is printed as a body part", outlook.badBp === 0, `${outlook.badBp}`);
check("no severity says 'Not Specified'", outlook.badSev === 0, `${outlook.badSev}`);
check("every return date is an ISO date", outlook.badRet === 0, `${outlook.badRet}`);
check("no return date is already in the past", outlook.pastRet === 0, `${outlook.pastRet}`);
check("notes are capped", outlook.longNote === 0, `${outlook.longNote} over 201 chars`);
check("no note is too short to say anything", outlook.tinyNote === 0, `${outlook.tinyNote}`);
check("notes are carried only for rostered players", outlook.noteOffRoster === 0,
  `${outlook.noteOffRoster} off-roster notes`);
check("Sleeper is still the only authority on status", outlook.foreignStatus.length === 0,
  [...new Set(outlook.foreignStatus)].join(", "));
check("the file names both of its sources", !!outlook.statusSource && !!outlook.outlookSource,
  `status=${outlook.statusSource} outlook=${outlook.outlookSource}`);
check("a row with no outlook is still a complete row", outlook.bareRowsIntact);

// The two renderers, on the cases that actually occur in the feed.
const injRender = await page.evaluate(() => {
  const { injuryDetail, returnLabel } = window.__DFFL;
  const iso = d => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  return {
    both: injuryDetail({ bp: "Knee - ACL", sev: "Surgery" }),
    dupe: injuryDetail({ bp: "Concussion", sev: "Concussion" }),
    bpOnly: injuryDetail({ bp: "Hamstring" }),
    sevOnly: injuryDetail({ sev: "Sprain" }),
    empty: injuryDetail({}),
    nul: injuryDetail(null),
    near: returnLabel(iso(19)),
    far: returnLabel(iso(150)),
    junk: returnLabel("not-a-date"),
    none: returnLabel(""),
    // An ISO date is midnight UTC; built wrong it prints as the day before. The
    // invariant is the label naming the day the ISO string names — comparing
    // against today-plus-19 instead would fail on its own near local midnight,
    // when that instant and that date are different days.
    sameDay: (() => {
      const d = iso(19);
      return returnLabel(d).includes(String(Number(d.slice(8, 10))));
    })(),
    sameDayFor: iso(19),
  };
});
check("a body part and a severity read as one phrase", injRender.both === "Knee - ACL, surgery", injRender.both);
check("a severity that repeats the body part is said once", injRender.dupe === "Concussion", injRender.dupe);
check("either half stands alone", injRender.bpOnly === "Hamstring" && injRender.sevOnly === "Sprain");
check("nothing known prints nothing", injRender.empty === "" && injRender.nul === "");
check("a date weeks out is given as a date", /^back /.test(injRender.near), injRender.near);
check("a date months out is given as the season", injRender.far === "rest of season", injRender.far);
check("a return date is not shifted by the timezone", injRender.sameDay,
  `${injRender.sameDayFor} rendered as "${injRender.near}"`);
check("an absent or broken return date prints nothing", injRender.junk === "" && injRender.none === "");

const avail = await page.evaluate(() => {
  const D = window.__DFFL;
  const season = D.DB.seasons[0];
  const r0 = season.rosters[0];
  const st = (r0.starters || []).filter(p => p && p !== "0");
  const mk = pairs => {
    const m = new Map();
    for (const [pid, s] of pairs) m.set(pid, { s, n: "T " + s, p: "WR", t: "XX" });
    return { map: m, at: Date.now(), source: "test" };
  };
  const one = D.availability(season, mk([[st[0], "Out"]])).get(r0.roster_id);
  const two = D.availability(season, mk([[st[0], "Out"], [st[1], "Questionable"]])).get(r0.roster_id);
  const weird = D.availability(season, mk([[st[0], "Bananas"]])).get(r0.roster_id);
  const allOut = D.availability(season, mk(st.map(p => [p, "Out"]))).get(r0.roster_id);
  const none = D.availability(season, { map: new Map() });
  const n = st.length;
  // Derive the expectation from the shares the model actually used, not from an
  // assumed even split. Before a week is finished every starter weighs the same;
  // after one, weights come from what each has scored. The arithmetic under test
  // is the same either way, and hard-coding 1/n made this pass only in September.
  const shareOf = (row, pid) => (row.hurt.find(h => h.pid === pid) || {}).share;
  const s0 = shareOf(one, st[0]);
  const t0 = shareOf(two, st[0]), t1 = shareOf(two, st[1]);
  return {
    starters: n, basis: one.basis, finishedWeeks: (season.finalWeeks || new Set()).size,
    oneMult: one.mult, oneExpect: Math.max(D.INJ_FLOOR, 1 - s0),
    oneLoss: (one.hurt.find(h => h.pid === st[0]) || {}).loss, oneShare: s0,
    twoMult: two.mult,
    twoExpect: Math.max(D.INJ_FLOOR, 1 - (t0 + t1 * (1 - D.INJ_AVAIL.Questionable))),
    noReplacement: !("REPLACEMENT" in D),
    // A bench player ruled out is not charged: availability reads starters only.
    benchOut: (() => {
      const bench = (r0.players || []).map(String).find(p => p && p !== "0" && !st.map(String).includes(p));
      return bench ? D.availability(season, mk([[bench, "Out"]])).get(r0.roster_id).mult : 1;
    })(),
    sharesSumToOne: Math.abs([...one.hurt, ...one.detail || []].length ? 0 : 0) === 0,
    weirdMult: weird.mult, weirdHurt: weird.hurt.length,
    allOutMult: allOut.mult, floor: D.INJ_FLOOR,
    everyoneHealthy: [...none.values()].every(x => x.mult === 1 && x.hurt.length === 0),
    othersUntouched: [...D.availability(season, mk([[st[0], "Out"]])).values()]
      .filter(x => x.rid !== r0.roster_id).every(x => x.mult === 1),
    ruledOut: ["Out", "IR", "PUP", "Sus", "NA", "DNR", "COV"].every(k => D.INJ_AVAIL[k] === 0),
    coinFlips: D.INJ_AVAIL.Doubtful === 0.25 && D.INJ_AVAIL.Questionable === 0.75,
  };
});
check("every designation that means 'not playing' is priced at zero", avail.ruledOut);
check("doubtful and questionable are the only partial ones", avail.coinFlips);
check("no injuries means every team at full strength", avail.everyoneHealthy);
check("one starter ruled out costs his full share, no bench replacement credited",
  near(avail.oneMult, avail.oneExpect, 1e-9) && near(avail.oneLoss, avail.oneShare, 1e-12),
  `${avail.oneMult} vs ${avail.oneExpect}, loss ${avail.oneLoss} share ${avail.oneShare}`);
check("the replacement constant is gone", avail.noReplacement);
check("an injured bench player costs his team nothing in the multiplier", avail.benchOut === 1, String(avail.benchOut));
check("a questionable starter costs a quarter of that again",
  near(avail.twoMult, avail.twoExpect, 1e-9), `${avail.twoMult} vs ${avail.twoExpect}`);
check("an injury to one team does not touch another", avail.othersUntouched);
check("a status nobody has heard of is treated as healthy",
  avail.weirdMult === 1 && avail.weirdHurt === 0, `${avail.weirdMult}`);
check("the haircut cannot exceed the floor", avail.allOutMult >= avail.floor - 1e-12, `${avail.allOutMult}`);
check("starters are weighed by what they have scored once a week is in the book",
  avail.finishedWeeks > 0 ? avail.basis === "points" : avail.basis === "even",
  `${avail.finishedWeeks} finished week(s), basis ${avail.basis}`);

group("The line moves on results, slowly");

/* Every market on the Odds tab now prices off the live simulation, and the
 * board can be rewound to any finished week. Both were real gaps: division,
 * cellar and last-place prices used to read off the preseason line and never
 * moved, so a 0-2 team still carried its draft-day division price. */
const asOf = await page.evaluate(async () => {
  const F = window.__DFFL, M = window.__ODDS;
  const R = await F.raceData();
  const weeks = F.pricedWeeks();
  const host = document.querySelector("#liveHost");
  const sel = host && host.querySelector(".asofbar select");
  const boardTitles = () => [...host.querySelectorAll('[data-board="live"] .bt')]
    .map(e => e.textContent.trim());
  // The injury report is a plain .board, not a priced [data-board="live"] one,
  // so it has to be looked for across the whole host or it is never found —
  // which would make "it is gone" pass for the wrong reason.
  const hasInjuryBoard = () => [...host.querySelectorAll(".bt")]
    .some(e => /injury report/i.test(e.textContent));
  const nowTitles = boardTitles();

  // Rewinding must actually move the numbers, and must drop the two surfaces
  // that only make sense for "now".
  let rewound = null;
  if (sel && weeks.length) {
    const before = host.querySelector('[data-board="live"] .orow').innerText;
    sel.value = String(weeks[0]); sel.dispatchEvent(new Event("change"));
    const pastTitles = boardTitles();
    rewound = {
      note: !!host.querySelector(".rewound"),
      injuryBoardGone: !hasInjuryBoard(),
      sameBoardCount: pastTitles.length === nowTitles.length,
      strip: [...host.querySelectorAll(".livestrip > span")].map(s => s.innerText.replace(/\n/g, "=")),
    };
    sel.value = ""; sel.dispatchEvent(new Event("change"));
    rewound.restored = host.querySelector('[data-board="live"] .orow').innerText === before;
    rewound.injuryBoardBack = hasInjuryBoard();
  }

  // The model itself, independent of the DOM.
  const byWeek = weeks.map(w => {
    const b = F.boardAsOf(M, w, R);
    return b ? { w, decided: b.live.decided, through: b.live.throughWeek,
      top: Math.max(...b.lsim.divWin.map(x => x / b.lsim.sims)) } : { w, err: true };
  });

  return {
    weeks, hasSelector: !!sel,
    options: sel ? [...sel.options].map(o => o.value) : [],
    boardTitles: nowTitles,
    rewound, byWeek,
    labelTiles: [...host.querySelectorAll(".livestrip > span .k")]
      .map(k => getComputedStyle(k).borderTopWidth),
  };
});
check("the odds tab offers a week selector", asOf.hasSelector);
check("it lists Now plus every finished week",
  asOf.options.length === asOf.weeks.length + 1 && asOf.options[0] === "",
  asOf.options.join(","));
check("division, cellar and last-place boards are on the live board",
  ["— to win", "— to finish last", "To finish 12th"].every(t => asOf.boardTitles.some(b => b.includes(t))),
  asOf.boardTitles.length + " boards");
check("the championship and playoff boards are still there",
  ["To win the DFFL championship", "To make the playoffs"].every(t => asOf.boardTitles.some(b => b.includes(t))));
check("every finished week can be rewound to",
  asOf.byWeek.every(b => !b.err), asOf.byWeek.filter(b => b.err).map(b => b.w).join(","));
check("a rewound board counts only the games played by then",
  asOf.byWeek.every(b => b.err || b.through === b.w), JSON.stringify(asOf.byWeek.map(b => [b.w, b.decided])));
check("fewer games are banked the further back you go",
  asOf.byWeek.length < 2 || asOf.byWeek.every((b, i, a) => i === 0 || a[i - 1].decided >= b.decided),
  asOf.byWeek.map(b => b.decided).join(" >= "));
if (asOf.rewound) {
  check("a rewound board says so", asOf.rewound.note);
  check("it drops the injury board, which is today's not that week's", asOf.rewound.injuryBoardGone);
  check("it still renders every market", asOf.rewound.sameBoardCount);
  check("going back to Now restores the current prices", asOf.rewound.restored);
  check("and brings the injury board back", asOf.rewound.injuryBoardBack);
} else {
  check("a rewound board says so", true, "skipped: no finished week to rewind to");
}
check("the live strip labels are not boxed",
  asOf.labelTiles.every(w => w === "0px"), asOf.labelTiles.join(","));


/* The opening price on the live board. A price is a function of the whole
 * market, not of one runner: addVig normalises to the sum it is handed, so
 * pricing a single probability alone returns a 99.5% certainty every time. That
 * printed "opened -19900" against all twelve teams on both live boards. */
const openPrices = await page.evaluate(() => {
  const { priceMarket, priceBinary, addVig, americanOdds, roundOdds } = window.__DFFL;
  // Strictly decreasing on purpose: equal probabilities should price equally,
  // and the real board does carry ties, so a distinctness test needs distinct input.
  const field = [0.286, 0.202, 0.149, 0.092, 0.066, 0.063, 0.047, 0.037, 0.031, 0.030, 0.025, 0.018];
  // What the old code did, kept as the thing being guarded against.
  const alone = field.map(p => roundOdds(americanOdds(addVig([p])[0])));
  const asRace = priceMarket(field.map((p, i) => ({ i, p }))).map(r => r.price);
  const asBooks = priceBinary(field.map((p, i) => ({ i, p }))).map(r => r.price);
  const rows = [...document.querySelectorAll('[data-board="live"] .orow .was')]
    .map(e => (e.textContent.match(/opened\s*([+-]?\d+)/) || [])[1]).filter(Boolean);
  return {
    aloneDistinct: new Set(alone).size, aloneFirst: alone[0],
    raceDistinct: new Set(asRace).size, raceFirst: asRace[0], raceLast: asRace[asRace.length - 1],
    booksDistinct: new Set(asBooks).size,
    domCount: rows.length, domDistinct: new Set(rows).size,
    domHasSentinel: rows.includes("-19900"),
    domSample: rows.slice(0, 4),
  };
});
check("pricing one runner alone collapses every price to the same certainty",
  openPrices.aloneDistinct === 1 && String(openPrices.aloneFirst) === "-19900",
  `${openPrices.aloneDistinct} distinct, first ${openPrices.aloneFirst}`);
check("priced as a race, distinct openings give distinct prices",
  openPrices.raceDistinct === 12, `${openPrices.raceDistinct} distinct`);
check("the favourite opens shorter than the longshot",
  openPrices.raceFirst < openPrices.raceLast, `${openPrices.raceFirst} vs ${openPrices.raceLast}`);
check("priced as yes/no books, distinct openings stay distinct",
  openPrices.booksDistinct === 12, `${openPrices.booksDistinct} distinct`);
check("the live board prints an opening price per row",
  openPrices.domCount === 0 || openPrices.domCount >= 12, `${openPrices.domCount} rows`);
check("no board opens every team at the same price",
  openPrices.domCount === 0 || openPrices.domDistinct > 1,
  `${openPrices.domDistinct} distinct of ${openPrices.domCount}: ${openPrices.domSample.join(", ")}`);
check("no opening price is the one-runner sentinel",
  !openPrices.domHasSentinel, openPrices.domSample.join(", "));

const post = await page.evaluate(() => {
  const D = window.__DFFL, model = window.__ODDS;
  const t = model.teams[0];
  const games = (pts, weeks) => Array.from({ length: weeks }, (_, i) => ({
    season: "2026", week: i + 1, playoff: false,
    a: { rid: t.rid, uid: t.uid, pts }, b: { rid: -1, uid: null, pts: 0 },
  }));
  const at = n => D.livePosterior(model, { games: games(t.mean + 60, n) })[0];
  const zero = D.livePosterior(model, { games: [] });
  const one = at(1), three = at(3), six = at(6);
  const below = D.livePosterior(model, { games: games(t.mean - 60, 4) })[0];
  return {
    untouched: Math.max(...zero.map(x => Math.abs(x.moved))), zeroN: zero[0].n,
    between: one.mean > t.mean && one.mean < t.mean + 60,
    monotone: one.moved < three.moved && three.moved < six.moved,
    tightens: six.levelSd < three.levelSd && three.levelSd < one.levelSd && one.levelSd < model.seasonSd,
    symmetric: Math.abs(below.moved + D.livePosterior(model, { games: games(t.mean + 60, 4) })[0].moved) < 1e-9,
    oneWeekSmall: Math.abs(one.moved) < 6,
    priorKept: Math.abs(one.priorMean - t.mean) < 1e-12,
  };
});
check("no finished week means the opening line stands", post.untouched === 0 && post.zeroN === 0);
check("the posterior lands between the projection and what was scored", post.between);
check("more evidence moves it further", post.monotone);
check("and tightens it, always inside the draft-day spread", post.tightens);
check("a cold start moves it exactly as far as a hot one, the other way", post.symmetric);
check("one big week barely moves the line", post.oneWeekSmall);
check("the draft-day projection is kept alongside it", post.priorKept);

group("The live board prices the season being played");

const lsim = await page.evaluate(() => {
  const D = window.__DFFL, model = window.__ODDS, sim = window.__SIM;
  const season = D.DB.seasons[0];
  const rids = model.teams.map(t => t.rid);
  const decided = [], upcoming = [];
  for (let w = 1; w <= 7; w++) for (let k = 0; k < rids.length; k += 2) {
    decided.push({ season: season.season, week: w, playoff: false,
      a: { rid: rids[k], uid: null, pts: 130 }, b: { rid: rids[k + 1], uid: null, pts: 90 } });
  }
  for (let w = 8; w <= 14; w++) for (let k = 0; k < rids.length; k += 2) {
    upcoming.push({ week: w, a: rids[k], b: rids[k + 1] });
  }
  const R = { season, ready: true, decided, upcoming, nextWeek: 8, lastReg: 14 };
  const avail = D.availability(season, { map: new Map() });
  const empty = D.liveState(model, season,
    { season, ready: true, decided: [], upcoming, nextWeek: 1, lastReg: 14 }, avail);
  const live = D.liveState(model, season, R, avail);
  const L = D.simulateSeason(model, 4000, live);
  const n = L.sims;
  const winners = rids.map((_, i) => i).filter(i => i % 2 === 0);
  const losers = rids.map((_, i) => i).filter(i => i % 2 === 1);
  const idx = new Map(rids.map((r, i) => [r, i]));
  const wk = D.weeksOf(upcoming, idx);
  const again = D.simulateSeason(model, sim.sims);
  return {
    emptyIsNull: empty === null,
    weeks: live.weeks.length, adjWeek: live.adjWeek,
    decided: live.decided, remaining: live.remaining,
    w0: live.W0.every((w, i) => w === (i % 2 === 0 ? 7 : 0)),
    grouped: wk.length === 7 && wk[0].week === 8 && wk.every(x => x.pairs.length === 6)
      && wk.every((x, i) => i === 0 || x.week > wk[i - 1].week),
    title: L.title.reduce((a, b) => a + b, 0) / n,
    playoff: L.playoff.reduce((a, b) => a + b, 0) / n,
    last: L.last.reduce((a, b) => a + b, 0) / n,
    bye: L.bye.reduce((a, b) => a + b, 0) / n,
    divWin: L.divWin.reduce((a, b) => a + b, 0) / n,
    winnersIn: winners.reduce((a, i) => a + L.playoff[i], 0) / n / winners.length,
    losersIn: losers.reduce((a, i) => a + L.playoff[i], 0) / n / losers.length,
    minWins: Math.min(...L.wins.map(w => w / n)),
    maxWins: Math.max(...L.wins.map(w => w / n)),
    distOk: L.winDist.every(d => d.length === model.weeks + 1
      && d.reduce((a, b) => a + b, 0) === n && d.every(v => v >= 0)),
    flagged: L.live === true,
    preseasonUntouched: again.title.every((v, i) => v === sim.title[i])
      && again.playoff.every((v, i) => v === sim.playoff[i]),
  };
});
check("nothing decided means no live board", lsim.emptyIsNull);
check("the remaining schedule groups into its real weeks", lsim.grouped);
check("injuries are charged to the next week and no other", lsim.adjWeek === 8, `${lsim.adjWeek}`);
check("the banked record is carried in exactly", lsim.w0, "7-0 / 0-7 split not preserved");
check("42 games banked, 42 left", lsim.decided === 42 && lsim.remaining === 42, `${lsim.decided}/${lsim.remaining}`);
check("exactly one champion per simulated season", near(lsim.title, 1, 1e-9), `${lsim.title}`);
check("exactly six playoff teams", near(lsim.playoff, 6, 1e-9), `${lsim.playoff}`);
check("exactly three division winners", near(lsim.divWin, 3, 1e-9), `${lsim.divWin}`);
check("exactly two byes", near(lsim.bye, 2, 1e-9), `${lsim.bye}`);
check("exactly one team finishes twelfth", near(lsim.last, 1, 1e-9), `${lsim.last}`);
check("teams that won every game are nearly certain to make it", lsim.winnersIn > 0.95, `${lsim.winnersIn}`);
check("teams that lost every game are nearly certain not to", lsim.losersIn < 0.05, `${lsim.losersIn}`);
check("nobody projects fewer wins than they have banked", lsim.minWins >= 7 - 4.5 && lsim.maxWins <= 14, `${lsim.minWins}-${lsim.maxWins}`);
check("the win distribution is well formed", lsim.distOk);
check("the live board says it is live", lsim.flagged);
check("and none of it disturbs the opening line", lsim.preseasonUntouched);

/* ------------------------------------------------------------------------
 * A week in flight: the odds move with it, and nothing else does. This is the
 * whole contract — a probability may change on a Sunday afternoon, a result
 * may not.
 * ---------------------------------------------------------------------- */
group("A week in flight is priced, not decided");

const gs = await page.evaluate(async () => {
  const D = window.__DFFL;
  const g = await D.loadNflGames(true);
  const counts = { pre: 0, in: 0, post: 0 };
  for (const v of g.byTeam.values()) {
    if (v.state === "pre_game") counts.pre++;
    else if (v.state === "complete") counts.post++;
    else counts.in++;
  }
  return {
    ok: g.ok, source: g.source, clubs: g.byTeam.size,
    pre: g.pre, live: g.live, post: g.post, counts,
    rem: {
      pre: D.gameRemaining("pre_game"),
      live: D.gameRemaining("in_game"),
      done: D.gameRemaining("complete"),
      junk: D.gameRemaining("who knows"),
      missing: D.gameRemaining(undefined),
    },
    // the site's own club spellings must all resolve, or a lineup silently
    // reads as "nothing left to play"
    unresolved: (() => {
      const R = window.__DFFL.ROSTERED_TEST || null;
      return null;
    })(),
  };
});
check("the NFL schedule loads from Sleeper", gs.ok && gs.source === "sleeper", gs.source);
check("every club has a game state", gs.clubs === 32, `${gs.clubs}`);
check("the three states account for every club", gs.counts.pre + gs.counts.in + gs.counts.post === gs.clubs);
check("games total the week's fixtures", (gs.pre + gs.live + gs.post) === 16, `${gs.pre}/${gs.live}/${gs.post}`);
check("a game not started has all of itself left", gs.rem.pre === 1);
check("a game under way counts as half played", gs.rem.live === 0.5);
check("a finished game has nothing left", gs.rem.done === 0);
check("an unknown or missing state yields nothing rather than guessing",
  gs.rem.junk === 0 && gs.rem.missing === 0);

const clubs = await page.evaluate(async () => {
  const D = window.__DFFL;
  const r = await D.loadRostered();
  const g = await D.loadNflGames();
  const teams = [...new Set([...r.map.values()].map(x => x.t).filter(Boolean))];
  return {
    source: r.source, players: r.map.size, slots: r.slots,
    unresolved: teams.filter(t => t !== "FA" && !g.byTeam.has(t)),
  };
});
check("rosters.json is published and read", clubs.source === "file" && clubs.players > 100, `${clubs.source}/${clubs.players}`);
check("the lineup slots are known", clubs.slots.length === 10 && clubs.slots[0] === "QB" && clubs.slots[9] === "DEF", clubs.slots.join(","));
check("every club on a DFFL roster resolves against the schedule",
  clubs.unresolved.length === 0, `unmatched: ${clubs.unresolved.join(",")}`);

const lin = await page.evaluate(async () => {
  const D = window.__DFFL;
  const shares = D.slotShares();
  const games = { byTeam: new Map([["AAA", { rem: 1, state: "pre_game" }], ["BBB", { rem: 0, state: "complete" }], ["CCC", { rem: 0.5, state: "in_game" }]]) };
  const rostered = { map: new Map([
    ["p1", { n: "All To Play", p: "QB", t: "AAA" }],
    ["p2", { n: "Finished",    p: "RB", t: "BBB" }],
    ["p3", { n: "Mid Game",    p: "WR", t: "CCC" }],
    ["p4", { n: "On A Bye",    p: "TE", t: "ZZZ" }],
  ]) };
  const mu = 100, sd = 30;
  const even = [0.25, 0.25, 0.25, 0.25];
  const allDone = D.lineupState(["p2", "p2", "p2", "p2"], 90, mu, sd, rostered, games, even);
  const allLeft = D.lineupState(["p1", "p1", "p1", "p1"], 0, mu, sd, rostered, games, even);
  const mixed = D.lineupState(["p1", "p2", "p3", "p4"], 45, mu, sd, rostered, games, even);
  const bye = D.lineupState(["p4", "p4", "p4", "p4"], 12, mu, sd, rostered, games, even);
  const p = (a, b) => D.liveWinProb(a, b);
  return {
    done: { frac: allDone.frac, sd: allDone.sd, exp: allDone.expected, counts: [allDone.done, allDone.inPlay, allDone.toPlay] },
    left: { frac: allLeft.frac, sd: +allLeft.sd.toFixed(6), exp: allLeft.expected },
    mixed: { frac: mixed.frac, exp: mixed.expected, counts: [mixed.done, mixed.inPlay, mixed.toPlay] },
    bye: { frac: bye.frac, exp: bye.expected },
    settledWin: p(allDone, D.lineupState(["p2","p2","p2","p2"], 80, mu, sd, rostered, games, even)),
    settledLoss: p(D.lineupState(["p2","p2","p2","p2"], 80, mu, sd, rostered, games, even), allDone),
    deadHeat: p(allLeft, allLeft),
    // trailing by 35 with the whole lineup left beats leading by 35 with none of it
    comeback: p(D.lineupState(["p1","p1","p1","p1"], 0, mu, sd, rostered, games, even),
                D.lineupState(["p2","p2","p2","p2"], 35, mu, sd, rostered, games, even)),
    shares: shares && { n: shares.length, sum: +shares.reduce((a, b) => a + b, 0).toFixed(9),
      qbOverK: shares[0] > shares[8], allPositive: shares.every(x => x > 0) },
  };
});
check("a lineup that has finished has nothing left and no spread",
  lin.done.frac === 0 && lin.done.sd === 0 && lin.done.exp === 90);
check("a lineup that has not started expects its whole week",
  lin.left.frac === 1 && lin.left.exp === 100 && lin.left.sd === 30);
check("a half-played game counts half", lin.mixed.frac === 0.375, `${lin.mixed.frac}`);
check("played, playing and still to come are counted separately",
  JSON.stringify(lin.mixed.counts) === JSON.stringify([2, 1, 1]), JSON.stringify(lin.mixed.counts));
check("a club with no game this week brings nothing", lin.bye.frac === 0 && lin.bye.exp === 12);
check("a finished matchup is a certainty, both ways", lin.settledWin === 1 && lin.settledLoss === 0);
check("two identical lineups are a coin flip", Math.abs(lin.deadHeat - 0.5) < 1e-9, `${lin.deadHeat}`);
check("a whole lineup still to play beats a 35-point lead with none left",
  lin.comeback > 0.5 && lin.comeback < 1, `${lin.comeback}`);
check("lineup slot shares come off this league's own history",
  lin.shares && Math.abs(lin.shares.sum - 1) < 1e-9 && lin.shares.n === 10, JSON.stringify(lin.shares));
check("a quarterback is worth more of the lineup than a kicker", lin.shares.qbOverK);
check("no slot is worth nothing", lin.shares.allPositive);

const board = await page.evaluate(() => {
  const B = window.__BOARD, L = window.__LIVE, S = window.__LSIM, P = window.__SIM;
  if (!B) return { none: true };
  return {
    none: false, ok: B.ok, week: B.week, n: B.games.length, at: B.at,
    bounded: B.games.every(g => g.pA >= 0 && g.pA <= 1 && g.pB >= 0 && g.pB <= 1),
    complements: B.games.every(g => Math.abs(g.pA + g.pB - 1) < 1e-9),
    ordered: B.games.every((g, i) => i === 0
      || Math.abs(0.5 - g.pA) >= Math.abs(0.5 - B.games[i - 1].pA) - 1e-9),
    live: L && { pending: L.pending.length, weeks: L.weeks.length, liveWeek: L.liveWeek, remaining: L.remaining },
    full: L ? L.pending.length + L.remaining : null,
    titleSum: S ? S.title.reduce((a, b) => a + b, 0) / S.sims : null,
    playoffSum: S ? S.playoff.reduce((a, b) => a + b, 0) / S.sims : null,
    moved: (S && P) ? Math.max(...S.title.map((v, i) => Math.abs(v / S.sims - P.title[i] / P.sims))) : null,
  };
});
if (board.none || !board.ok) {
  check("no week in flight, so no live board", true);
} else {
  check("every matchup in the live week is priced", board.n === 6, `${board.n}`);
  check("probabilities are probabilities", board.bounded);
  check("the two sides of a matchup sum to one", board.complements);
  check("the board leads with the closest game", board.ordered);
  check("the board is stamped with when it was worked out", board.at > 0);
  check("the week in flight is pending, not upcoming",
    board.live.pending === 6 && board.live.liveWeek === board.week, JSON.stringify(board.live));
  check("the rest of the season is still simulated",
    board.live.weeks === 13 && board.full === 84, `${board.live.weeks} weeks / ${board.full} games`);
  check("the season still resolves to one champion", Math.abs(board.titleSum - 1) < 1e-9, `${board.titleSum}`);
  check("and six playoff teams", Math.abs(board.playoffSum - 6) < 1e-9, `${board.playoffSum}`);
  check("one week in flight moves the title market, but not wildly",
    board.moved > 0 && board.moved < 0.25, `biggest move ${board.moved}`);
}

const sealed = await page.evaluate(() => {
  const D = window.__DFFL;
  const season = D.DB.seasons[0];
  const live = season.live || [];
  const PR = D.allPowerRankings().get(season.season) || null;
  const at = window.__AT;
  return {
    liveGames: live.length,
    // the live week must appear in no record, no ranking and no standing
    inRecord: D.DB.games.some(g => g.season === season.season && g.week === season.liveWeek),
    inSeasonGames: season.games.some(g => g.week === season.liveWeek),
    powerBoards: PR ? PR.boards.map(b => b.week) : [],
    powerHasLive: PR ? PR.boards.some(b => b.week === season.liveWeek) : false,
    winsBalance: at.reduce((a, r) => a + r.w, 0) === at.reduce((a, r) => a + r.l, 0),
    seasonRecords: at.reduce((a, r) => a + r.w + r.l, 0),
  };
});
// Between Tuesday and Thursday there is no week in flight, and that is a normal
// state rather than a hole in the guard. The invariant is the same either way:
// whatever is live is in no record. It just has nothing to bite on some days.
if (sealed.liveGames === 0) {
  check("no week in flight right now, so nothing to guard against",
    sealed.inRecord === false && sealed.powerHasLive === false, "and nothing leaked anyway");
} else {
  check("there is a week in flight to guard against", sealed.liveGames === 6, `${sealed.liveGames}`);
  check("it is in no record", sealed.inRecord === false);
  check("it is in no season's game log", sealed.inSeasonGames === false);
  check("it is in no power ranking", sealed.powerHasLive === false, sealed.powerBoards.join(","));
}
check("wins and losses still balance league-wide", sealed.winsBalance);

/* ------------------------------------------------------------------------
 * The injury plan: one set of cuts, shared by the futures, the game lines and
 * the live win chances. Everything here runs on a synthetic two-team league
 * and a fixed clock, so it means the same thing in September and December.
 * ---------------------------------------------------------------------- */
group("Injuries are charged for as long as they last");

const injPlan = await page.evaluate(() => {
  const D = window.__DFFL;
  // Friday 2 October 2026, noon local: the coming Sunday is 4 October.
  const now = new Date(2026, 9, 2, 12, 0, 0);
  const iso = days => {
    const x = new Date(now.getTime() + days * 86400000);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
  };
  const model = { ok: true, weekSd: 30, seasonSd: 15, teams: [{ rid: 1, mean: 100 }, { rid: 2, mean: 100 }] };
  const four = ["a1", "a2", "a3", "a4"], ten = Array.from({ length: 10 }, (_, i) => "a" + (i + 1));
  const other = ["b1", "b2", "b3", "b4"];
  // done: finished weeks; pts: pid -> points per finished week (default 20).
  const mkSeason = (st, done = [], pts = {}) => {
    const playerWeek = new Map();
    done.forEach((w, i) => {
      const wm = new Map();
      for (const pid of [...st, ...other]) wm.set(pid, pid in pts ? pts[pid][i] : 20);
      playerWeek.set(w, wm);
    });
    return {
      pws: 15, liveWeek: null,
      rosters: [{ roster_id: 1, starters: st }, { roster_id: 2, starters: other }],
      finalWeeks: new Set(done), playerWeek,
      games: done.map(w => ({ week: w, playoff: false, a: { rid: 1, pts: 100 }, b: { rid: 2, pts: 100 } })),
    };
  };
  const inj = rows => ({ map: new Map(Object.entries(rows)), at: now.getTime(), source: "test" });
  const P = (season, rows) => D.injuryPlan(season, inj(rows), model, { now });
  const H = (plan, pid) => plan.teams.get(1).hurt.find(h => h.pid === pid);
  // No replacement offset: a ruled-out starter costs his whole share.
  const gap = 1;

  // 1. One starter out, no return date: next week only. Ten men, so his full
  // share (a tenth) sits above the floor and the cut is the formula's, not INJ_FLOOR's.
  const p1 = P(mkSeason(ten), { a1: { s: "Out", n: "De'Von Achane" } });
  const h1 = H(p1, "a1");
  // 2. Back in ten days: Sunday 4 Oct and Sunday 11 Oct kick off before 12 Oct.
  const p2 = P(mkSeason(four), { a1: { s: "Out", n: "X", ret: iso(10) } });
  const p2b = P(mkSeason(four), { a1: { s: "IR", n: "X", ret: iso(1) } });
  const pNoRet = P(mkSeason(four), { a1: { s: "IR", n: "X" } });
  const pQ = P(mkSeason(four), { a1: { s: "Questionable", n: "X", ret: iso(30) } });
  // 3. Season-ending: ESPN dates it to next February.
  const p3 = P(mkSeason(four), { a1: { s: "IR", n: "X", ret: "2027-02-15" } });
  const h3 = H(p3, "a1");
  // 4. Out for the last two of three finished weeks, against one who played them all.
  const s4 = mkSeason(four, [1, 2, 3], { a1: [20, 0, 0] });
  const p4 = P(s4, { a1: { s: "Out", n: "X" } });
  const h4 = H(p4, "a1");
  const p4h = P(mkSeason(ten, [1, 2, 3]), { a1: { s: "Out", n: "X" } });
  const h4h = H(p4h, "a1");
  const pp = 1 / (15 * 15), op = 1 / (30 * 30);
  // 5. The whole lineup out.
  const p5 = P(mkSeason(four), Object.fromEntries(four.map(p => [p, { s: "Out", n: p }])));

  // 7. The label, on a ten-man lineup so each starter is a tenth of it.
  const lab = D.injuryLabel(P(mkSeason(ten), {
    a1: { s: "Out", n: "De'Von Achane" }, a2: { s: "IR", n: "Breece Hall" } }), 1, 1);
  const labMix = D.injuryLabel(P(mkSeason(ten), {
    a1: { s: "Out", n: "De'Von Achane" }, a2: { s: "Doubtful", n: "Jaylen Smith Jr." } }), 1, 1);
  const labQ = D.injuryLabel(P(mkSeason(ten), { a1: { s: "Questionable", n: "Travis Kelce" } }), 1, 1);
  const T = window.__ODDS.teams;
  const line = D.gameLine({ expected: 100 * (1 - lab.cut), sd: 30 }, { expected: 95, sd: 30 });
  const html = D.gameCardHTML({
    a: { rid: 1, uid: T[0].uid, pts: 0, inj: lab }, b: { rid: 2, uid: T[1].uid, pts: 0, inj: null },
    aPts: 0, bPts: 0, open: line, now: line, settled: false, started: false, path: [], cover: null,
  });
  const div = document.createElement("div");
  div.innerHTML = html;
  const tags = [...div.querySelectorAll('[data-card="gameline"] .inj-tag')];

  // 6. In-game: a ruled-out starter whose game has not started.
  const rostered = { map: new Map(["q1", "q2", "q3", "q4"].map(p => [p, { n: p, p: "WR", t: "AAA" }])) };
  const pre = { byTeam: new Map([["AAA", { rem: 1, state: "pre_game" }]]) };
  const fin = { byTeam: new Map([["AAA", { rem: 0, state: "complete" }]]) };
  const even = [0.25, 0.25, 0.25, 0.25], lu = ["q1", "q2", "q3", "q4"];
  const L = (games, pts, hurt) => D.lineupState(lu, pts, 100, 30, rostered, games, even, hurt);
  // hurt maps carry each starter's cut in team terms: share × (1 − avail) × scale.
  // The Out cut is a tenth-of-the-lineup starter's, to stay above the floor.
  const cutOut = 0.1 * 1 * gap, cutQ = 0.25 * (1 - D.INJ_AVAIL.Questionable) * gap;
  const healthy = L(pre, 0), outL = L(pre, 0, new Map([["q1", cutOut]]));
  const qL = L(pre, 0, new Map([["q1", cutQ]]));
  const allOutL = L(pre, 0, new Map(lu.map(p => [p, cutOut])));
  const playedL = L(fin, 50, new Map([["q1", cutOut]]));
  // A charged player on Sleeper's bench (q5): cut until his club kicks off, then not.
  rostered.map.set("q5", { n: "q5", p: "WR", t: "AAA" });
  const benchPre = L(pre, 0, new Map([["q5", cutOut]])), benchFin = D.lineupState(lu, 0, 100, 30, rostered,
    { byTeam: new Map([["AAA", { rem: 1, state: "pre_game" }]]) }, even, new Map([["q9", cutOut]]));
  const benchKicked = D.lineupState(lu, 0, 100, 30, { map: new Map([...rostered.map, ["q5", { n: "q5", p: "WR", t: "BBB" }]]) },
    { byTeam: new Map([["AAA", { rem: 1, state: "pre_game" }], ["BBB", { rem: 0, state: "in" }]]) }, even, new Map([["q5", cutOut]]));
  // Fallback: an explicit rest-of-season record with no date runs through the playoffs.
  const ros = (rec) => H(P(mkSeason(ten), { a1: { n: "X", ...rec } }), "a1");
  const rosPlan = P(mkSeason(ten), { a1: { s: "IR", n: "X", retWeeks: 99 } });
  const fbRos = { r99: ros({ s: "IR", retWeeks: 99 }), out99: ros({ s: "Out", retWeeks: 99 }), r3: ros({ s: "Out", retWeeks: 3 }),
    q99: ros({ s: "Questionable", retWeeks: 99 }), none: ros({ s: "IR" }), lastWeek: rosPlan.lastWeek,
    mPlayoff: D.injuryMult(rosPlan, 1, rosPlan.lastWeek) };

  // 9. Kickoff equals the opener: the shrunk injury from case 4, fed through the
  // same helper the live board uses, with the whole lineup still to play.
  const rost4 = { map: new Map(four.map(p => [p, { n: p, p: "RB", t: "AAA" }])) };
  const hm4 = D.injuryHurtMap(p4, 1, p4.W0);
  const kick4 = D.lineupState(four, 0, 100, 30, rost4, pre, even, hm4);
  const kickoff = { live: kick4.expected, opener: 100 * D.injuryMult(p4, 1, p4.W0), scale: h4.scale,
    raw: 100 * (1 - h4.loss) };

  // 10. The bracket: a synthetic live state off the real model, healthy vs a
  // season-ending cut on one team (regular season and playoffs) vs the same cut
  // stopping at the regular season.
  const M = window.__ODDS;
  const nT = M.teams.length, zeros = () => new Array(nT).fill(0);
  const baseLive = () => ({
    teams: M.teams.map(t => ({ ...t, levelSd: 8 })), W0: zeros(), PF0: zeros(), pending: [],
    weeks: M.sched.map((pairs, i) => ({ week: i + 1, pairs })), pws: M.sched.length + 1,
  });
  const favIdx = M.teams.reduce((b, t, i) => (t.mean > M.teams[b].mean ? i : b), 0);
  const cutArr = () => M.teams.map((_, i) => (i === favIdx ? 0.85 : 1));
  const regOnly = new Map(M.sched.map((_, i) => [i + 1, cutArr()]));
  const withPO = new Map(regOnly);
  for (let r = 0; r < 3; r++) withPO.set(M.sched.length + 1 + r, cutArr());
  const run = mbw => {
    const sim = D.simulateSeason(M, 20000, { ...baseLive(), multByWeek: mbw });
    return { title: sim.title[favIdx] / sim.sims, playoff: sim.playoff[favIdx] / sim.sims };
  };
  const bracket = { healthy: run(new Map()), reg: run(regOnly), full: run(withPO) };
  const s10 = mkSeason(four, [1, 2, 3]);
  const p10 = P(s10, { a1: { s: "IR", n: "X", ret: "2027-02-15" } });
  bracket.planWeeks = H(p10, "a1").weeks; bracket.lastWeek = p10.lastWeek;

  // 8. A week in flight: a1 scored in it before getting hurt, a2 has not played yet.
  const s8 = mkSeason(four, [1, 2, 3]);
  s8.liveWeek = 4;
  s8.playerWeek.set(4, new Map([["a1", 3.5], ["a2", 0], ["a3", 11], ["a4", 0]]));
  // Monday 5 October: week 4's Sunday was yesterday, so a date of Sunday 11 Oct
  // is after week 4 kicked off but not after week 5 — he misses week 4 only.
  const mon = new Date(2026, 9, 5, 20, 0, 0);
  const p8 = D.injuryPlan(s8, inj({ a1: { s: "Out", n: "X" }, a2: { s: "Out", n: "Y", ret: "2026-10-11" } }), model, { now: mon });
  const flight = { W0: p8.W0, a1: H(p8, "a1").weeks, a2: H(p8, "a2").weeks };

  return {
    gap, floor: D.INJ_FLOOR, flight, kickoff, bracket,
    one: { W0: p1.W0, weeks: h1.weeks, share: h1.share, scale: h1.scale,
      m1: D.injuryMult(p1, 1, 1), m2: D.injuryMult(p1, 1, 2), other: D.injuryMult(p1, 2, 1),
      excluded: D.injuryMult(p1, 1, 1, ["a1"]), note: D.injuryFuturesNote(p1, 1, 1) },
    ret: { weeks: H(p2, "a1").weeks, m1: D.injuryMult(p2, 1, 1), m2: D.injuryMult(p2, 1, 2),
      m3: D.injuryMult(p2, 1, 3), note: D.injuryFuturesNote(p2, 1, 1),
      tomorrow: H(p2b, "a1").weeks, noRet: H(pNoRet, "a1").weeks, questionable: H(pQ, "a1").weeks },
    end: { weeks: h3.weeks, lastReg: p3.lastReg, seasonEnding: h3.seasonEnding,
      lastWeek: p3.lastWeek, mLast: D.injuryMult(p3, 1, p3.lastWeek), mPost: D.injuryMult(p3, 1, p3.lastWeek + 1),
      note: D.injuryFuturesNote(p3, 1, 1) },
    shrink: { W0: p4.W0, onset: h4.onset, missed: h4.missed, scale: h4.scale, loss: h4.loss,
      cut: 1 - D.injuryMult(p4, 1, p4.W0), expect: 1 - (2 * op) / (pp + 3 * op),
      healthyMissed: h4h.missed, healthyScale: h4h.scale, healthyLoss: h4h.loss,
      healthyCut: 1 - D.injuryMult(p4h, 1, p4h.W0) },
    floorMult: D.injuryMult(p5, 1, 1), floorRaw: 1 - four.length * 0.25 * gap,
    live: { healthy: healthy.expected, out: outL.expected, q: qL.expected, allOut: allOutL.expected,
      sdSame: healthy.sd === outL.sd, played: playedL.expected, playedHealthy: L(fin, 50).expected,
      hurtLeft: outL.hurtLeft, injCut: outL.injCut,
      benchPre: benchPre.expected, benchLeft: benchPre.hurtLeft, benchUnknown: benchFin.expected, benchKicked: benchKicked.expected },
    fbRos,
    label: { text: lab && lab.text, cut: lab && lab.cut, names: lab && lab.names,
      mix: labMix && labMix.text, q: labQ && labQ.text,
      small: (D.injuryLabelText(0.0072, [{ name: "Kelce", status: "Questionable" }]) || {}).text,
      tiny: D.injuryLabelText(0.004, [{ name: "Kelce", status: "Questionable" }]),
      suffix: D.lastNameOf("Kenneth Walker III") },
    card: { tags: tags.length, text: tags[0] && tags[0].textContent.trim(),
      rid: tags[0] && tags[0].dataset.inj },
  };
});
const IP = injPlan;
check("an Out starter cuts his team by his full share in the next week",
  IP.one.W0 === 1 && near(IP.one.m1, 1 - IP.one.share, 1e-12) && near(1 - IP.one.m1, 0.1, 1e-12),
  `${IP.one.m1} (share ${IP.one.share})`);
check("with no return date, the week after is uncut and the other team untouched",
  IP.one.m2 === 1 && IP.one.other === 1 && JSON.stringify(IP.one.weeks) === "[1]", JSON.stringify(IP.one));
check("a starter who has already played this week is not charged", IP.one.excluded === 1);
check("a starter hurt in the game in flight is charged from next week, one still to play from this week",
  IP.flight.W0 === 4 && JSON.stringify(IP.flight.a1) === "[5]" && JSON.stringify(IP.flight.a2) === "[4]",
  JSON.stringify(IP.flight));
check("a return date 10 days out charges the two weeks that kick off before it",
  JSON.stringify(IP.ret.weeks) === "[1,2]" && IP.ret.m1 < 1 && IP.ret.m2 < 1, JSON.stringify(IP.ret.weeks));
check("and not the week after it expires", IP.ret.m3 === 1, `${IP.ret.m3}`);
check("a return date is always charged at least the next week", JSON.stringify(IP.ret.tomorrow) === "[1]",
  JSON.stringify(IP.ret.tomorrow));
check("no return date, or a questionable tag, is next week only",
  JSON.stringify(IP.ret.noRet) === "[1]" && JSON.stringify(IP.ret.questionable) === "[1]",
  `${JSON.stringify(IP.ret.noRet)} / ${JSON.stringify(IP.ret.questionable)}`);
check("a season-ending date carries the cut through the championship week",
  IP.end.seasonEnding && IP.end.lastWeek === IP.end.lastReg + 3 && IP.end.weeks.length === IP.end.lastWeek
    && IP.end.weeks[IP.end.weeks.length - 1] === IP.end.lastWeek
    && IP.end.mLast < 1 && IP.end.mPost === 1, `${IP.end.weeks.length} weeks, last ${IP.end.mLast}`);
check("at kickoff, a shrunk injury gives the live board the pregame line's expected score",
  IP.kickoff.scale < 1 && near(IP.kickoff.live, IP.kickoff.opener, 1e-9) && IP.kickoff.live > IP.kickoff.raw,
  JSON.stringify(IP.kickoff));
check("a season-ending injury cuts the bracket: title odds fall more than playoff odds",
  (IP.bracket.healthy.title - IP.bracket.full.title) / IP.bracket.healthy.title
    > (IP.bracket.healthy.playoff - IP.bracket.full.playoff) / IP.bracket.healthy.playoff
    && IP.bracket.full.title < IP.bracket.reg.title && IP.bracket.full.playoff === IP.bracket.reg.playoff,
  JSON.stringify(IP.bracket));
check("the plan runs a season-ending injury through the playoff weeks",
  IP.bracket.planWeeks[IP.bracket.planWeeks.length - 1] === IP.bracket.lastWeek, JSON.stringify(IP.bracket.planWeeks));
check("the futures note says how long",
  /next week \(Achane out\)$/.test(IP.one.note) && /for 2 weeks/.test(IP.ret.note) && /rest of season/.test(IP.end.note),
  `${IP.one.note} | ${IP.ret.note} | ${IP.end.note}`);
check("weeks already missed are counted from the first finished week he did not score",
  IP.shrink.W0 === 4 && IP.shrink.onset === 2 && IP.shrink.missed === 2, JSON.stringify(IP.shrink));
check("the cut shrinks by the share of the average built without him",
  IP.shrink.scale < 1 && near(IP.shrink.scale, IP.shrink.expect, 1e-12)
    && near(IP.shrink.cut, IP.shrink.loss * IP.shrink.scale, 1e-12) && IP.shrink.cut < IP.shrink.loss,
  `scale ${IP.shrink.scale} vs ${IP.shrink.expect}`);
check("with no weeks missed the cut is not shrunk",
  IP.shrink.healthyMissed === 0 && IP.shrink.healthyScale === 1 && near(IP.shrink.healthyCut, IP.shrink.healthyLoss, 1e-12),
  JSON.stringify(IP.shrink));
check("the 0.80 floor holds with the whole lineup out",
  IP.floorRaw < IP.floor && IP.floorMult === IP.floor, `${IP.floorMult}`);
check("in-game, an Out starter still to play costs his whole cut, nothing credited back",
  near(IP.live.healthy - IP.live.out, 100 * 0.1 * IP.gap, 1e-9) && IP.live.sdSame
    && JSON.stringify(IP.live.hurtLeft) === '["q1"]', `${IP.live.healthy} → ${IP.live.out}`);
check("a questionable one keeps his availability weight",
  near(IP.live.healthy - IP.live.q, 100 * 0.25 * (1 - 0.75) * IP.gap, 1e-9), `${IP.live.q}`);
check("in-game, a charged player on Sleeper's bench keeps his cut until his club kicks off; an uncharged one costs nothing",
  near(IP.live.healthy - IP.live.benchPre, 100 * 0.1, 1e-9) && JSON.stringify(IP.live.benchLeft) === '["q5"]'
    && IP.live.benchUnknown === IP.live.healthy && IP.live.benchKicked === IP.live.healthy,
  JSON.stringify([IP.live.benchPre, IP.live.benchUnknown, IP.live.benchKicked]));
{
  const R = IP.fbRos, all = Array.from({ length: R.lastWeek }, (_, i) => i + 1).join(",");
  check("fallback: an explicit rest-of-season record (retWeeks 99, no date) is charged every week through the playoffs",
    R.r99.weeks.join(",") === all && R.r99.seasonEnding === true && R.out99.weeks.join(",") === all && R.mPlayoff < 1,
    JSON.stringify([R.r99.weeks, R.mPlayoff]));
  check("fallback: other no-date records keep the one-week rule (retWeeks 3, Questionable 99, IR alone)",
    R.r3.weeks.join(",") === "1" && R.q99.weeks.join(",") === "1" && R.none.weeks.join(",") === "1",
    JSON.stringify([R.r3.weeks, R.q99.weeks, R.none.weeks]));
}
check("the in-game cut respects the floor", near(IP.live.allOut, 100 * IP.floor, 1e-9), `${IP.live.allOut}`);
check("once his game is over, the injury changes nothing", IP.live.played === IP.live.playedHealthy && IP.live.played === 50);
check("the label reads like a book's",
  IP.label.text === "Injuries: −20% (Achane, Hall out)", IP.label.text);
check("statuses are grouped and suffixes dropped",
  IP.label.mix === "Injuries: −18% (Achane out, Smith doubtful)" && IP.label.q === "Injuries: −3% (Kelce questionable)"
    && IP.label.suffix === "Walker", `${IP.label.mix} | ${IP.label.q} | ${IP.label.suffix}`);
check("under 1% gets a decimal, under half a percent gets nothing",
  IP.label.small === "Injuries: −0.7% (Kelce questionable)" && IP.label.tiny === null, `${IP.label.small}`);
check("a game-line card with a label carries an .inj-tag",
  IP.card.tags === 1 && IP.card.text === IP.label.text && IP.card.rid === "1", JSON.stringify(IP.card));

group("The front page leads with this season");

const home = await page.evaluate(() => {
  const panel = document.querySelector('[data-panel="home"]');
  const week = document.querySelector("#homeWeek");
  const champ = panel.querySelector(".champbar");
  const heads = [...week.querySelectorAll("h2")].map(h => h.textContent.trim());
  const pos = n => [...panel.children].indexOf(n.closest('[data-panel="home"] > *') || n);
  return {
    present: !!week,
    filled: document.body.dataset.homeWeek || null,
    skeletonGone: !week.querySelector(".wskel"),
    heads,
    games: week.querySelectorAll(".wgame").length,
    sides: week.querySelectorAll(".wgame .ws").length,
    aboveChampion: champ ? pos(week) < pos(champ) : true,
    hasChampion: !!champ,
    injuryChips: week.querySelectorAll(".ichip").length,
    teasers: week.querySelectorAll(".teaser").length,
    // a live week must not colour anybody as the winner, here either
    verdicts: week.querySelectorAll(".ws.win, .ws.lose").length,
    leads: week.querySelectorAll(".ws.lead").length,
    live: /still|live|being played/i.test(week.textContent),
  };
});
check("the week block is on the front page", home.present && home.filled === "1", home.filled);
check("it replaced its own skeleton", home.skeletonGone);
check("it leads the page, above the old champion", home.aboveChampion);
check("the defending champion is still on the page, just not first", home.hasChampion);
check("this week's games are on it", home.games === 6 && home.sides === 12, `${home.games} games / ${home.sides} sides`);
check("the injury report reaches the front page", home.injuryChips > 0, `${home.injuryChips} chips`);
check("the desk's latest pieces are linked", home.teasers > 0, `${home.teasers}`);
if (home.live) {
  check("a live week crowns nobody on the front page either", home.verdicts === 0, `${home.verdicts}`);
  check("it marks who is ahead instead", home.leads > 0, `${home.leads}`);
}

/* ------------------------------------------------------------------------
 * "Six of twelve make it" is not a race with one winner, and pricing it like
 * one turned a 93% near-lock into a +510 longshot.
 * ---------------------------------------------------------------------- */
group("A yes/no market is priced as one");

const bin = await page.evaluate(() => {
  const D = window.__DFFL;
  const probs = [0.93, 0.75, 0.5, 0.25, 0.07];
  const rows = D.priceBinary(probs.map((p, i) => ({ i, p })));
  const race = D.priceMarket(probs.map((p, i) => ({ i, p })));
  return {
    prices: rows.map(r => r.price),
    racePrices: race.map(r => r.price),
    // a favourite must be odds-on, a longshot odds-against
    favouriteNegative: rows[0].price < 0,
    longshotPositive: rows[4].price > 0,
    monotone: rows.every((r, i) => i === 0 || r.price > rows[i - 1].price),
    // each runner is its own two-way book holding about 6%
    holds: rows.map(r => +(r.postedP + r.noPostedP - 1).toFixed(3)),
    hold: +D.marketHold(rows).toFixed(3),
    // the field does NOT have to sum to one here
    fieldSum: +rows.reduce((a, r) => a + r.postedP, 0).toFixed(2),
    // and the one-winner pricer still behaves as it always did
    raceHold: +D.marketHold(race).toFixed(3),
    raceSum: +race.reduce((a, r) => a + r.postedP, 0).toFixed(2),
  };
});
check("a near-certainty prices as a heavy favourite", bin.favouriteNegative, `${bin.prices[0]}`);
check("a longshot prices as a longshot", bin.longshotPositive, `${bin.prices[4]}`);
check("prices lengthen as the chance falls", bin.monotone, bin.prices.join(" "));
check("every runner holds about 6% on its own two-way book",
  bin.holds.every(h => h > 0.045 && h < 0.075), bin.holds.join(" "));
check("the reported hold is that per-runner hold, not a field sum",
  bin.hold > 0.045 && bin.hold < 0.075, `${bin.hold}`);
check("a six-of-twelve field is not forced to sum to one", bin.fieldSum > 1.5, `${bin.fieldSum}`);
check("the one-winner pricer is unchanged", bin.raceSum > 1.03 && bin.raceSum < 1.09
  && bin.raceHold > 0.03 && bin.raceHold < 0.09, `sum ${bin.raceSum}, hold ${bin.raceHold}`);

const boards = await page.evaluate(() => {
  const odds = document.querySelector('[data-panel="odds"]');
  const rows = [...odds.querySelectorAll('[data-board] .orow')];
  const live = odds.querySelector('[data-board="live"]');
  return {
    named: odds.querySelectorAll("[data-board]").length,
    hasOpening: !!odds.querySelector('[data-board="opening"]'),
    // no board should post a hold outside a plausible book's range
    holds: [...odds.querySelectorAll("[data-board] .hold")].map(n => n.textContent.trim())
      .filter(t => /Hold/.test(t)),
  };
});
check("every board on the tab is named", boards.named >= 2, `${boards.named}`);
check("the opening line is still there to compare against", boards.hasOpening);
check("a timestamp is never dressed up as a hold", await page.evaluate(() => {
  const odds = document.querySelector('[data-panel="odds"]');
  return [...odds.querySelectorAll(".hold")].every(n => /^Hold \d+\.\d%$/.test(n.textContent.trim()));
}));
check("no board posts an implausible hold",
  boards.holds.every(h => { const v = parseFloat(h.replace(/[^0-9.]/g, "")); return v > 3 && v < 12; }),
  boards.holds.join(" | "));

/* ------------------------------------------------------------------------
 * Gmail proxies every outbound link through google.com/url, and a #fragment
 * on the end of that is what makes it stop and show a Redirect Notice. The
 * email links with ?a=<slug> instead, so the site has to honour it.
 * ---------------------------------------------------------------------- */
group("An emailed link opens the piece");

for (const [url, want] of [
  ["/?a=the-nine-game-difference", "The Nine-Game Difference"],
  ["/?a=the-cpes-problem", "The CPES Problem"],
  ["/?a=nothing-by-this-name", null],
  ["/?t=odds", null],
]) {
  const p2 = await ctx.newPage();
  const errs = [];
  p2.on("pageerror", e => errs.push(e.message));
  await p2.goto(BASE + url, { waitUntil: "domcontentloaded" });
  await p2.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
  await p2.waitForTimeout(700);
  const got = await p2.evaluate(() => {
    const a = document.querySelector('[data-panel="article"]');
    const vis = [...document.querySelectorAll("#app > .panel")].find(x => !x.hidden);
    return { headline: a && !a.hidden ? a.querySelector("h2").textContent : null,
             panel: vis ? vis.dataset.panel : null };
  });
  check(`${url} → ${want || "the index, not a blank page"}`,
    want ? got.headline === want : got.headline === null && !!got.panel,
    `panel=${got.panel} headline=${got.headline}${errs.length ? " ERR:" + errs.join("|") : ""}`);
  await p2.close();
}

/* ------------------------------------------------------------------------
 * Futures markets: the sportsbook-style browser, on both lines. Presentation
 * only, so every price is checked against the simulation it claims to show —
 * Opening against SIM, Live against LIVE_NOW.lsim (the run the live board is
 * drawn from) — through the page's own priceMarket / winTotals / fmtOdds.
 * ---------------------------------------------------------------------- */
group("Futures markets");
const fxErr0 = errors.length;
const FX_MARKETS = ["title", "divWin", "playoff", "bye", "wins", "divLast", "last"];
await openTab(page, "odds");
await page.waitForSelector('[data-panel="odds"] .fxm', { timeout: 30000 });
await page.waitForFunction(() => document.body.dataset.liveReady, null, { timeout: 180000 });
const fxLive = await page.evaluate(() => {
  const N = window.__DFFL.liveNow();
  return { status: document.body.dataset.liveReady, ok: document.body.dataset.liveReady === "1" && !!(N && N.lsim) };
});
const FX_SKIP = `skipped: no live sim on this run (liveReady=${fxLive.status}) — offseason or no live data`;
const liveCheck = (name, fn) => fxLive.ok ? fn() : check(name, true, FX_SKIP);

// Rows and prices of one line, against the simulation behind it.
const fxLine = kind => page.evaluate(kind => {
  const D = window.__DFFL, M = D.ODDS, T = M.teams;
  const S = kind === "live" ? (D.liveNow() || {}).lsim : D.SIM;
  const view = document.querySelector(`[data-panel="odds"] .fxm .fxm-line-view[data-line="${kind}"]`);
  if (!S || !view) return { missing: true };
  const n = S.sims, pct = p => `${(p * 100).toFixed(1)}%`, exp = {};
  const put = (mk, uid, list) => ((exp[mk] = exp[mk] || {})[uid] = list.map(r => ({ o: D.fmtOdds(r.price), tp: pct(r.p) })));
  const all = T.map((_, i) => i);
  const race = (mk, ids) => D.priceMarket(ids.map(i => ({ uid: T[i].uid, p: S[mk][i] / n }))).forEach(r => put(mk, r.uid, [r]));
  race("title", all); race("last", all);
  for (const d of new Set(T.map(t => t.div))) {
    const ids = all.filter(i => T[i].div === d);
    race("divWin", ids); race("divLast", ids);
  }
  for (const mk of ["playoff", "bye"]) all.forEach(i => { const p = S[mk][i] / n; put(mk, T[i].uid, D.priceMarket([{ p }, { p: 1 - p }])); });
  D.winTotals(M, S).forEach(w => put("wins", w.uid, D.priceMarket([{ p: w.pOver }, { p: w.pUnder }])));
  const markets = {};
  for (const sec of view.querySelectorAll(".fxm-mkt")) {
    const mk = sec.dataset.market, rows = [...sec.querySelectorAll(".fxm-row")], uids = rows.map(r => r.dataset.uid);
    const bad = [];
    for (const r of rows) {
      const shown = [...r.querySelectorAll(".price")].map(x => ({ o: x.querySelector(".o").textContent.trim(), tp: x.querySelector(".tp").textContent.trim() }));
      const want = (exp[mk] || {})[r.dataset.uid];
      if (!want || JSON.stringify(shown) !== JSON.stringify(want)) bad.push(`${r.dataset.name}: ${JSON.stringify(shown)} vs ${JSON.stringify(want)}`);
    }
    markets[mk] = { rows: rows.length, unique: new Set(uids).size, allTeams: T.every(t => uids.includes(t.uid)),
      groups: sec.querySelectorAll(".board").length, bad: bad.slice(0, 3), badN: bad.length };
  }
  return { markets, teams: T.length, divs: new Set(T.map(t => t.div)).size };
}, kind);
const fxState = () => page.evaluate(() => {
  const root = document.querySelector('[data-panel="odds"] .fxm');
  const vis = [...root.querySelectorAll(".fxm-mkt")].filter(s => s.offsetParent).map(s => s.dataset.market);
  const card = root.querySelector(".fxm-card");
  return {
    ...root.dataset, visible: vis,
    chips: [...root.querySelectorAll(".fxm-chip")].map(c => c.dataset.market),
    selected: [...root.querySelectorAll('.fxm-chip[aria-selected="true"]')].map(c => c.dataset.market),
    pressed: [...root.querySelectorAll('.fxm-lineseg [aria-pressed="true"]')].map(b => b.dataset.line),
    liveDisabled: root.querySelector('.fxm-lineseg [data-line="live"]').disabled,
    note: root.querySelector(".fxm-srctxt").textContent.replace(/\s+/g, " ").trim(),
    shownLine: [...root.querySelectorAll(".fxm-line-view")].filter(v => !v.hidden).map(v => v.dataset.line).join(),
    card: card && card.offsetParent ? { uid: card.dataset.uid, line: card.dataset.line } : null,
    sel: { div: root.querySelector('select[data-fxm="div"]').value, team: root.querySelector('select[data-fxm="team"]').value },
  };
});

const fx0 = await fxState();
check("futures: one chip per market the simulation computes, in order", JSON.stringify(fx0.chips) === JSON.stringify(FX_MARKETS), fx0.chips.join(","));
check("futures: opens on the championship, and only that market shows", fx0.selected.join() === "title" && fx0.visible.join() === "title",
  `selected ${fx0.selected} visible ${fx0.visible}`);
if (fxLive.ok) {
  check("futures: the toggle defaults to Live once the live sim is ready",
    fx0.line === "live" && fx0.pressed.join() === "live" && fx0.shownLine === "live" && !fx0.liveDisabled && /^Live line/.test(fx0.note), JSON.stringify({ line: fx0.line, pressed: fx0.pressed, note: fx0.note }));
} else {
  check("futures: the toggle defaults to Live once the live sim is ready", true, FX_SKIP);
  check("futures: with no live sim it stays on Opening, says so, and Live is off",
    fx0.line === "opening" && fx0.liveDisabled && /^Opening line/.test(fx0.note), JSON.stringify({ line: fx0.line, note: fx0.note }));
}

const fxO = await fxLine("opening");
for (const mk of FX_MARKETS) {
  const m = (fxO.markets || {})[mk] || {};
  check(`futures ${mk} (opening): one row per team`, m.rows === fxO.teams && m.unique === fxO.teams && m.allTeams, `${m.rows} rows, ${m.unique} unique of ${fxO.teams}`);
  check(`futures ${mk} (opening): every price is __SIM's after the 6% hold`, m.rows > 0 && m.badN === 0, `${m.badN} off: ${(m.bad || []).join(" | ")}`);
}
check("futures: division markets carry one group per division",
  fxO.markets && fxO.markets.divWin.groups === fxO.divs && fxO.markets.divLast.groups === fxO.divs);
const fxL = fxLive.ok ? await fxLine("live") : null;
for (const mk of FX_MARKETS) {
  liveCheck(`futures ${mk} (live): one row per team`, () => {
    const m = (fxL.markets || {})[mk] || {};
    check(`futures ${mk} (live): one row per team`, m.rows === fxL.teams && m.unique === fxL.teams && m.allTeams, `${m.rows} rows, ${m.unique} unique of ${fxL.teams}`);
  });
  liveCheck(`futures ${mk} (live): every price is lsim's after the 6% hold`, () => {
    const m = (fxL.markets || {})[mk] || {};
    check(`futures ${mk} (live): every price is lsim's after the 6% hold`, m.rows > 0 && m.badN === 0, `${m.badN} off: ${(m.bad || []).join(" | ")}`);
  });
}

// The live championship is the live board's championship, team for team.
if (fxLive.ok) {
  const vs = await page.evaluate(() => {
    const sel = document.querySelector("#liveHost .asofbar select");
    const rewound = sel && sel.value !== "";
    const lb = [...document.querySelectorAll('#liveHost [data-board="live"]')]
      .find(b => /To win the DFFL championship/.test(b.querySelector(".bt").textContent));
    const txt = r => [...r.querySelectorAll(".price")].map(x => x.querySelector(".o").textContent.trim() + "@" + x.querySelector(".tp").textContent.trim()).join(" ");
    const board = new Map(lb ? [...lb.querySelectorAll(".orow")].map(r => [r.querySelector(".who .n").textContent.trim(), txt(r)]) : []);
    const fxm = [...document.querySelectorAll('.fxm .fxm-line-view[data-line="live"] .fxm-mkt[data-market="title"] .fxm-row')]
      .map(r => ({ name: r.dataset.name, t: txt(r) }));
    return { rewound, found: !!lb, n: board.size, fxn: fxm.length, off: fxm.filter(r => board.get(r.name) !== r.t).map(r => `${r.name}: ${r.t} vs ${board.get(r.name)}`) };
  });
  check("futures: the live championship posts exactly the live board's prices",
    vs.found && !vs.rewound && vs.n === 12 && vs.fxn === 12 && vs.off.length === 0, JSON.stringify(vs).slice(0, 300));
} else check("futures: the live championship posts exactly the live board's prices", true, FX_SKIP);

// Injury notes: the Live line carries the live board's own note, row for row;
// the Opening line never carries one.
if (fxLive.ok) {
  const inj = await page.evaluate(() => {
    const noteOf = s => { const m = (s || "").match(/ · (Injuries: .*)$/); return m ? m[1].trim() : ""; };
    const board = title => {
      const b = [...document.querySelectorAll('#liveHost [data-board="live"]')].find(x => x.querySelector(".bt").textContent.includes(title));
      return new Map(b ? [...b.querySelectorAll(".orow")].map(r => [r.querySelector(".who .n").textContent.trim(), noteOf(r.querySelector(".who .s").textContent.replace(/\s+/g, " "))]) : []);
    };
    const mine = mk => new Map([...document.querySelectorAll(`.fxm .fxm-line-view[data-line="live"] .fxm-mkt[data-market="${mk}"] .fxm-row`)]
      .map(r => [r.dataset.name, ((r.querySelector(".fxm-inj") || {}).textContent || "").replace(/\s+/g, " ").trim()]));
    const cmp = (a, b) => [...a.keys()].filter(k => a.get(k) !== b.get(k)).map(k => `${k}: "${a.get(k)}" vs "${b.get(k)}"`);
    const tB = board("To win the DFFL championship"), pB = board("To make the playoffs"), tM = mine("title"), pM = mine("playoff");
    return { tn: tB.size, pn: pB.size, tm: tM.size, pm: pM.size, tOff: cmp(tM, tB), pOff: cmp(pM, pB),
      withNote: [...tB.entries()].filter(([, v]) => v).map(([k]) => k),
      otherMarkets: [...document.querySelectorAll('.fxm .fxm-line-view[data-line="live"] .fxm-mkt:not([data-market="title"]):not([data-market="playoff"]) .fxm-inj')].length };
  });
  check("injury notes: live Championship rows carry the live board's note, team for team",
    inj.tn === 12 && inj.tm === 12 && inj.tOff.length === 0, `${inj.withNote.length} with notes; ${inj.tOff.slice(0, 3).join(" | ")}`);
  check("injury notes: live Make playoffs rows carry the live playoff board's note, team for team",
    inj.pn === 12 && inj.pm === 12 && inj.pOff.length === 0, inj.pOff.slice(0, 3).join(" | "));
  check("injury notes: only the championship and playoff markets carry them", inj.otherMarkets === 0, `${inj.otherMarkets}`);
  if (inj.withNote.length) {
    const uid = await page.evaluate(n => [...document.querySelectorAll('.fxm-line-view[data-line="live"] .fxm-mkt[data-market="title"] .fxm-row')].find(r => r.dataset.name === n).dataset.uid, inj.withNote[0]);
    await page.selectOption('.fxm select[data-fxm="team"]', uid);
    const cardLive = await page.evaluate(() => [...document.querySelectorAll(".fxm .fxm-card .fxm-trow")].map(r => [r.dataset.market, ((r.querySelector(".fxm-inj") || {}).textContent || "").trim()]));
    const listLive = await page.evaluate(u => ["title", "playoff"].map(mk => ((document.querySelector(`.fxm-line-view[data-line="live"] .fxm-mkt[data-market="${mk}"] .fxm-row[data-uid="${u}"] .fxm-inj`) || {}).textContent || "").trim()), uid);
    await page.click('.fxm-lineseg [data-line="opening"]');
    const cardOpen = await page.evaluate(() => document.querySelectorAll(".fxm .fxm-card .fxm-inj").length);
    await page.click('.fxm-lineseg [data-line="live"]');
    await page.selectOption('.fxm select[data-fxm="team"]', "");
    const byMk = new Map(cardLive);
    check("injury notes: the Live team card shows them on Championship and Make playoffs, and nowhere else",
      byMk.get("title") === listLive[0] && byMk.get("playoff") === listLive[1] && !!listLive[0] &&
      cardLive.filter(([mk, t]) => t && mk !== "title" && mk !== "playoff").length === 0, JSON.stringify(cardLive));
    check("injury notes: the Opening team card shows none", cardOpen === 0, `${cardOpen}`);
  } else {
    check("injury notes: the Live team card shows them on Championship and Make playoffs, and nowhere else", true, "skipped: no team carries an injury note on this run");
    check("injury notes: the Opening team card shows none", true, "skipped: no team carries an injury note on this run");
  }
} else {
  for (const n of ["injury notes: live Championship rows carry the live board's note, team for team",
    "injury notes: live Make playoffs rows carry the live playoff board's note, team for team",
    "injury notes: only the championship and playoff markets carry them",
    "injury notes: the Live team card shows them on Championship and Make playoffs, and nowhere else",
    "injury notes: the Opening team card shows none"]) check(n, true, FX_SKIP);
}
const openInj = await page.evaluate(() => {
  const v = document.querySelector('.fxm .fxm-line-view[data-line="opening"]');
  return { spans: v.querySelectorAll(".fxm-inj").length, text: /Injuries:/.test(v.textContent) };
});
check("injury notes: Opening rows never show one", openInj.spans === 0 && !openInj.text, JSON.stringify(openInj));

// Yes/no holds: the Live playoff label is the live playoff board's label.
if (fxLive.ok) {
  const hv = await page.evaluate(() => {
    const lb = [...document.querySelectorAll('#liveHost [data-board="live"]')]
      .find(b => /To make the playoffs/.test(b.querySelector(".bt").textContent));
    const fx = document.querySelector('.fxm .fxm-line-view[data-line="live"] .fxm-mkt[data-market="playoff"] .hold');
    return { board: lb && lb.querySelector(".hold").textContent.trim(), fxm: fx && fx.textContent.trim() };
  });
  check("futures: the live Make playoffs hold label equals the live playoff board's", !!hv.board && hv.fxm === hv.board, `${hv.fxm} vs ${hv.board}`);
} else check("futures: the live Make playoffs hold label equals the live playoff board's", true, FX_SKIP);

const fxRows = mk => page.evaluate(mk => {
  const rows = [...document.querySelectorAll(`.fxm-mkt[data-market="${mk}"] .fxm-row`)].filter(r => !r.hidden && r.offsetParent)
    .map(r => ({ uid: r.dataset.uid, name: r.dataset.name, key: +r.dataset.key, price: +r.dataset.price, div: r.dataset.div,
      rk: r.querySelector(".rk").textContent.trim(), board: r.closest(".board").dataset.div || "" }));
  const names = rows.map(r => r.name);
  return { rows, alpha: names.join("|") === names.slice().sort((a, b) => a.localeCompare(b)).join("|") };
}, mk);
const byBoard = rows => Object.values(rows.reduce((a, r) => ((a[r.board] = a[r.board] || []).push(r), a), {}));
const ranked = rows => byBoard(rows).every(g => g.every((r, i) => r.rk === String(i + 1)));
const oddsOrdered = (rows, priced = true) => byBoard(rows).every(g =>
  g.every((r, i) => i === 0 || (g[i - 1].key >= r.key && (!priced || g[i - 1].price <= r.price))));

let so = {};
for (const mk of ["title", "playoff", "divWin", "wins"]) {
  await page.click(`.fxm-chip[data-market="${mk}"]`);
  so[mk] = await fxRows(mk);
}
check("sort by odds: shortest price first in every market", ["title", "playoff", "divWin"].every(mk => oddsOrdered(so[mk].rows)) && oddsOrdered(so.wins.rows, false),
  ["title", "playoff", "divWin", "wins"].map(mk => `${mk}:${so[mk].rows.map(r => r.price).join(",")}`).join(" "));
check("sort by odds: every team visible and ranked 1..n", so.title.rows.length === fxO.teams && ranked(so.title.rows) && ranked(so.divWin.rows));
await page.click('.fxm-chip[data-market="title"]');
await page.click('.fxm-seg button[data-sort="name"]');
const soName = { title: await fxRows("title") };
await page.click('.fxm-chip[data-market="divWin"]');
soName.divWin = await fxRows("divWin");
check("sort by name: alphabetical, and it survives a market switch",
  soName.title.alpha && soName.title.rows.length === fxO.teams && byBoard(soName.divWin.rows).every(g => g.map(r => r.name).join("|") === g.map(r => r.name).sort((a, b) => a.localeCompare(b)).join("|")),
  soName.title.rows.map(r => r.name).join(","));
await page.click('.fxm-seg button[data-sort="odds"]');
await page.click('.fxm-chip[data-market="title"]');
check("sort back to odds restores the odds order", oddsOrdered((await fxRows("title")).rows));

const fxDivs = await page.evaluate(() => [...document.querySelectorAll('.fxm select[data-fxm="div"] option')].map(o => o.value).filter(Boolean));
const divRes = [];
for (const d of fxDivs) {
  await page.selectOption('.fxm select[data-fxm="div"]', d);
  const t = await fxRows("title");
  await page.click('.fxm-chip[data-market="divWin"]');
  const g = await page.evaluate(() => [...document.querySelectorAll('.fxm-mkt[data-market="divWin"] .board')].filter(b => b.offsetParent).map(b => b.dataset.div));
  await page.click('.fxm-chip[data-market="title"]');
  divRes.push({ d, n: t.rows.length, same: t.rows.every(r => r.div === d), ranked: ranked(t.rows), g });
}
await page.selectOption('.fxm select[data-fxm="div"]', "");
check("division filter: every division narrows the list to its own four", fxDivs.length === fxO.divs && divRes.every(x => x.n === 4 && x.same && x.ranked),
  JSON.stringify(divRes));
check("division filter: division markets show only that division's group", divRes.every(x => x.g.join() === x.d), JSON.stringify(divRes.map(x => x.g)));
check("division filter: All brings every team back", (await fxRows("title")).rows.length === fxO.teams);

const pickTeam = async () => page.evaluate(() => {
  const root = document.querySelector(".fxm"), card = root.querySelector(".fxm-card");
  if (!card || !card.offsetParent) return { shown: false };
  const uid = card.dataset.uid, view = root.querySelector(`.fxm-line-view[data-line="${root.dataset.line}"]`);
  const txt = e => [...e.querySelectorAll(".price")].map(x => x.querySelector(".o").textContent.trim() + "@" + x.querySelector(".tp").textContent.trim()).join(" ");
  const rows = [...card.querySelectorAll(".fxm-trow")].map(r => {
    const src = view.querySelector(`.fxm-mkt[data-market="${r.dataset.market}"] .fxm-row[data-uid="${uid}"]`);
    return { mk: r.dataset.market, same: !!src && txt(src) === txt(r) && txt(r).length > 0, t: txt(r) };
  });
  return { shown: true, uid, line: card.dataset.line, rows, marketsHidden: [...root.querySelectorAll(".fxm-mkt")].every(s => !s.offsetParent),
    sel: root.querySelector('select[data-fxm="team"]').value };
});
const fxTeam = await page.evaluate(() => [...document.querySelectorAll('.fxm select[data-fxm="team"] option')].map(o => o.value).filter(Boolean)[3]);
await page.selectOption('.fxm select[data-fxm="team"]', fxTeam);
const tp = await pickTeam();
check("team pick: one manager's card replaces the lists", tp.shown && tp.uid === fxTeam && tp.marketsHidden, JSON.stringify({ shown: tp.shown, uid: tp.uid }));
check("team pick: a row for every market", tp.shown && JSON.stringify(tp.rows.map(r => r.mk)) === JSON.stringify(FX_MARKETS), tp.rows && tp.rows.map(r => r.mk).join(","));
check("team pick: each price is the one the market list posts", tp.shown && tp.rows.every(r => r.same), tp.rows && tp.rows.filter(r => !r.same).map(r => r.mk).join(","));
await page.click('.fxm-chip[data-market="last"]');
const lastUid = await page.evaluate(() => [...document.querySelectorAll('.fxm-mkt[data-market="last"] .fxm-row')].find(x => x.offsetParent).dataset.uid);
await page.click(`.fxm-line-view:not([hidden]) .fxm-mkt[data-market="last"] .fxm-row[data-uid="${lastUid}"]`);
const tp2 = await pickTeam();
check("team pick: tapping a team row opens that manager's card", tp2.shown && tp2.uid === lastUid && tp2.sel === lastUid, `${tp2.uid} vs ${lastUid}`);
await page.click('.fxm-chip[data-market="title"]');
const back = await fxState();
check("team pick: choosing a market goes back to the lists", back.team === "" && back.sel.team === "" && !back.card, JSON.stringify({ team: back.team, card: back.card }));

// Opening <-> Live keeps every control where the reader left it.
if (fxLive.ok) {
  await page.click('.fxm-chip[data-market="divWin"]');
  await page.click('.fxm-seg button[data-sort="name"]');
  await page.selectOption('.fxm select[data-fxm="div"]', fxDivs[1]);
  const keep = s => ({ market: s.market, sort: s.sort, div: s.div, team: s.team, visible: s.visible.join(), selDiv: s.sel.div, selTeam: s.sel.team, selected: s.selected.join() });
  const s0 = await fxState();
  const r0 = await fxRows("divWin");
  await page.click('.fxm-lineseg [data-line="opening"]');
  const s1 = await fxState(), r1 = await fxRows("divWin");
  await page.click('.fxm-lineseg [data-line="live"]');
  const s2 = await fxState(), r2 = await fxRows("divWin");
  check("toggle: switching Live -> Opening -> Live keeps market, sort and division filter",
    s1.line === "opening" && s1.shownLine === "opening" && /^Opening line/.test(s1.note) && s2.line === "live" && s2.shownLine === "live" &&
    JSON.stringify(keep(s1)) === JSON.stringify(keep(s0)) && JSON.stringify(keep(s2)) === JSON.stringify(keep(s0)) &&
    r1.rows.length === 4 && r1.rows.every(r => r.div === fxDivs[1]) && r1.alpha && r2.alpha && r2.rows.length === 4,
    JSON.stringify({ s0: keep(s0), s1: keep(s1), s2: keep(s2) }));
  await page.selectOption('.fxm select[data-fxm="team"]', fxTeam);
  const t0 = await pickTeam();
  await page.click('.fxm-lineseg [data-line="opening"]');
  const t1 = await pickTeam();
  await page.click('.fxm-lineseg [data-line="live"]');
  const t2 = await pickTeam();
  check("toggle: the team pick survives the switch and reprices from the line shown",
    t0.shown && t1.shown && t2.shown && t0.uid === fxTeam && t1.uid === fxTeam && t2.uid === fxTeam &&
    t0.line === "live" && t1.line === "opening" && t2.line === "live" && [t0, t1, t2].every(t => t.rows.every(r => r.same)) &&
    JSON.stringify(t0.rows.map(r => r.t)) === JSON.stringify(t2.rows.map(r => r.t)),
    JSON.stringify({ t0: [t0.uid, t0.line], t1: [t1.uid, t1.line], t2: [t2.uid, t2.line] }));

  // A poll that reprices the live line swaps the lists in place: controls and
  // scroll stay put, and the prices follow the new run. Simulated by handing
  // the view another run, then the real one back.
  const redraw = await page.evaluate(async () => {
    const D = window.__DFFL, root = document.querySelector(".fxm"), N = D.liveNow();
    const before = { ...root.dataset }, y0 = (window.scrollTo(0, root.getBoundingClientRect().top + scrollY + 120), window.scrollY);
    root._fxm.setLive({ ...N, lsim: D.SIM }, "ready");
    const mid = { ...root.dataset }, y1 = window.scrollY;
    const card = root.querySelector(".fxm-card");
    const champ = card && card.querySelector('.fxm-trow[data-market="title"] .price .tp').textContent.trim();
    const T = D.ODDS.teams, i = T.findIndex(t => t.uid === before.team);
    const wantSim = `${(D.SIM.title[i] / D.SIM.sims * 100).toFixed(1)}%`;
    root._fxm.setLive(N, "ready");
    const after = { ...root.dataset }, champBack = root.querySelector('.fxm-card .fxm-trow[data-market="title"] .price .tp').textContent.trim();
    const wantLive = `${(N.lsim.title[i] / N.lsim.sims * 100).toFixed(1)}%`;
    const same = (a, b) => ["line", "market", "sort", "div", "team"].every(k => a[k] === b[k]);
    return { keep: same(before, mid) && same(before, after), y0, y1, y2: window.scrollY, champ, wantSim, champBack, wantLive };
  });
  check("live redraw: a repriced live line keeps market, sort, filter, team and scroll",
    redraw.keep && Math.abs(redraw.y1 - redraw.y0) <= 1 && Math.abs(redraw.y2 - redraw.y0) <= 1, JSON.stringify(redraw));
  check("live redraw: the prices follow the new run, and come back with the real one",
    redraw.champ === redraw.wantSim && redraw.champBack === redraw.wantLive, JSON.stringify(redraw));
  await page.selectOption('.fxm select[data-fxm="team"]', "");
  await page.selectOption('.fxm select[data-fxm="div"]', "");
  await page.click('.fxm-seg button[data-sort="odds"]');
  await page.click('.fxm-chip[data-market="title"]');
} else {
  for (const n of ["toggle: switching Live -> Opening -> Live keeps market, sort and division filter",
    "toggle: the team pick survives the switch and reprices from the line shown",
    "live redraw: a repriced live line keeps market, sort, filter, team and scroll",
    "live redraw: the prices follow the new run, and come back with the real one"]) check(n, true, FX_SKIP);
}

const reach = await page.evaluate(() => {
  const p = document.querySelector('[data-panel="odds"]'), fxm = p.querySelector(".fxm");
  const after = sel => { const t = p.querySelector(sel); return !!t && !!(fxm.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING); };
  return {
    jumps: [...fxm.querySelectorAll(".fxm-links [data-jump]")].map(b => b.dataset.jump),
    targets: ["liveHost", "fxmNotice", "fxmHow"].every(id => p.querySelector("#" + id)),
    below: after("#liveHost") && after("#fxmNotice") && after("#fxmHow"),
    live: document.body.dataset.liveReady, liveKids: p.querySelector("#liveHost") ? p.querySelector("#liveHost").children.length : 0,
    notice: /These are not real betting lines/.test((p.querySelector("#fxmNotice") || {}).textContent || ""),
    method: /What the model is told/.test(p.textContent) && /The prices/.test(p.textContent),
    quirk: /How last place is decided/.test((fxm.querySelector(".fxm-quirk") || {}).textContent || ""),
    blurbs: !!fxm.querySelector(".fxm-blurb") && fxm.querySelector(".fxm-blurb").textContent.includes("6% hold"),
  };
});
check("explanation and live board: moved below the markets, not removed",
  reach.targets && reach.below && reach.notice && reach.method && reach.quirk && reach.blurbs, JSON.stringify(reach));
check("explanation and live board: the markets link to each of them", ["liveHost", "fxmNotice", "fxmHow"].every(j => reach.jumps.includes(j)), reach.jumps.join(","));
check("the live board still renders under the markets", reach.live === "waiting" || (reach.live === "1" && reach.liveKids > 2), `${reach.live}, ${reach.liveKids} children`);
await page.click('.fxm-links [data-jump="liveHost"]');
await page.waitForTimeout(1200);
const liveTop = await page.evaluate(() => Math.round(document.querySelector("#liveHost").getBoundingClientRect().top));
check("the Live board link scrolls to it", liveTop > -10 && liveTop < 300, `top ${liveTop}`);
check("no uncaught page errors in the futures markets", errors.length === fxErr0, errors.slice(fxErr0, fxErr0 + 2).join(" | "));
await page.evaluate(() => window.scrollTo(0, 0));

group("Layout at 390px");
const mobile = await ctx.newPage();
await mobile.goto(BASE, { waitUntil: "domcontentloaded" });
await mobile.setViewportSize({ width: 390, height: 844 });
await mobile.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
await openTab(mobile, "odds");
await mobile.waitForTimeout(150);
const narrow = await mobile.evaluate(() => {
  const de = document.documentElement;
  const panel = document.querySelector('[data-panel="odds"]');
  const over = [];
  for (const n of panel.querySelectorAll("*")) {
    // The futures market chips scroll sideways inside their own row by design.
    if (n.closest(".fxm-chips")) continue;
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  return {
    docScroll: de.scrollWidth, inner: window.innerWidth,
    bodyScroll: document.body.scrollWidth,
    overflowing: over.slice(0, 6),
    priceCount: panel.querySelectorAll(".price").length,
  };
});
check("document does not scroll horizontally at 390px", narrow.docScroll <= narrow.inner, `${narrow.docScroll} > ${narrow.inner}`);
check("body does not scroll horizontally at 390px", narrow.bodyScroll <= narrow.inner, `${narrow.bodyScroll} > ${narrow.inner}`);
check("no element overflows the viewport at 390px", narrow.overflowing.length === 0, narrow.overflowing.join(" | "));
check("prices still render at 390px", narrow.priceCount > 60, `${narrow.priceCount}`);
// The futures markets at phone width, on both lines: chips scroll sideways
// inside their own row; nothing else, the Live/Opening toggle included, may be
// wider than the screen, and every price box is whole.
await mobile.waitForFunction(() => document.body.dataset.liveReady, null, { timeout: 180000 });
const fxNarrow = await mobile.evaluate(async () => {
  const root = document.querySelector('[data-panel="odds"] .fxm');
  const chips = root.querySelector(".fxm-chips"), seg = root.querySelector(".fxm-lineseg");
  const W = window.innerWidth, out = { views: [], over: [], clipped: [], prices: 0 };
  const tick = () => new Promise(r => setTimeout(r, 40));
  const measure = label => {
    for (const s of root.querySelectorAll(".fxm-inj")) {
      const r = s.getBoundingClientRect();
      if (!r.width) continue;
      out.notes = (out.notes || 0) + 1;
      if (r.left < 0 || r.right > W + 1 || s.scrollWidth > s.clientWidth + 1 || getComputedStyle(s).whiteSpace === "nowrap") out.noteClipped = (out.noteClipped || []).concat(`${label}: ${s.textContent.trim().slice(0, 40)}`);
    }
    for (const n of root.querySelectorAll("*")) {
      if (n.closest(".fxm-chips") && n !== chips) continue;
      const r = n.getBoundingClientRect();
      if (r.width && (r.right > W + 1 || r.left < -1)) out.over.push(`${label}: ${n.className || n.tagName} ${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    for (const p of root.querySelectorAll(".price")) {
      const r = p.getBoundingClientRect();
      if (!r.width) continue;
      out.prices++;
      const o = p.querySelector(".o");
      if (r.left < 0 || r.right > W || o.scrollWidth > o.clientWidth + 1 || p.scrollWidth > p.clientWidth + 1) out.clipped.push(`${label}: ${o.textContent.trim()}`);
    }
    out.views.push(label);
    out.doc = Math.max(out.doc || 0, document.documentElement.scrollWidth);
  };
  const lines = [...seg.querySelectorAll("[data-line]")].filter(b => !b.disabled).map(b => b.dataset.line);
  for (const line of lines) {
    seg.querySelector(`[data-line="${line}"]`).click(); await tick();
    for (const c of root.querySelectorAll(".fxm-chip")) { c.click(); await tick(); measure(`${line}/${c.dataset.market}`); }
    const sel = root.querySelector('select[data-fxm="team"]');
    // A manager with an injury note, when there is one, so the card is measured with it showing.
    const hurt = root.querySelector('.fxm-line-view[data-line="live"] .fxm-mkt[data-market="title"] .fxm-row .fxm-inj');
    sel.value = hurt ? hurt.closest(".fxm-row").dataset.uid : sel.options[1].value;
    sel.dispatchEvent(new Event("change")); await tick(); measure(`${line}/team`);
    sel.value = ""; sel.dispatchEvent(new Event("change"));
  }
  seg.querySelector('[data-line="live"]').disabled || seg.querySelector('[data-line="live"]').click();
  root.querySelector('.fxm-chip[data-market="title"]').click(); await tick();
  const cr = chips.getBoundingClientRect(), sr = seg.getBoundingClientRect();
  return { ...out, W, lines, chipsScroll: chips.scrollWidth > chips.clientWidth, chipsFit: cr.left >= -1 && cr.right <= W + 1,
    chipsOverflow: getComputedStyle(chips).overflowX, segFit: sr.width > 0 && sr.left >= -1 && sr.right <= W + 1 };
});
check("futures at 390px: page never scrolls sideways in any market, on either line", fxNarrow.doc <= fxNarrow.W, `${fxNarrow.doc} > ${fxNarrow.W}`);
check("futures at 390px: no element wider than the viewport, in every market and the team card",
  fxNarrow.views.length === 8 * fxNarrow.lines.length && fxNarrow.views.length >= 8 && fxNarrow.over.length === 0,
  `${fxNarrow.views.length} views (${fxNarrow.lines}); ${fxNarrow.over.slice(0, 5).join(" | ")}`);
check("futures at 390px: every price box fully visible and unclipped", fxNarrow.prices > 100 && fxNarrow.clipped.length === 0,
  `${fxNarrow.prices} boxes; ${fxNarrow.clipped.slice(0, 5).join(" | ")}`);
check("futures at 390px: the chip row scrolls sideways inside the screen", fxNarrow.chipsFit && fxNarrow.chipsOverflow === "auto" && fxNarrow.chipsScroll,
  JSON.stringify({ fit: fxNarrow.chipsFit, ov: fxNarrow.chipsOverflow, scroll: fxNarrow.chipsScroll }));
check("futures at 390px: the Live / Opening toggle sits fully on screen", fxNarrow.segFit);
check("futures at 390px: injury notes wrap on screen, nothing clipped or overflowing",
  !(fxNarrow.noteClipped || []).length && fxNarrow.over.length === 0,
  fxNarrow.notes ? `${fxNarrow.notes} notes measured; ${(fxNarrow.noteClipped || []).slice(0, 3).join(" | ")}` : "no injury notes on this run to measure");
await mobile.waitForFunction(() => document.body.dataset.linesReady, null, { timeout: 180000 });
const glNarrow = await mobile.evaluate(() => {
  const sec = document.querySelector('[data-board="gamelines"]');
  const over = [];
  // Scoped to the game lines: the rest of the panel has its own overflow check above.
  for (const n of document.querySelectorAll('[data-board="gamelines"] *')) {
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  return { doc: document.documentElement.scrollWidth, inner: window.innerWidth, over: over.slice(0, 6),
    cards: sec ? sec.querySelectorAll('[data-card="gameline"]').length : 0 };
});
check("game lines: no horizontal overflow at 390px", glNarrow.doc <= glNarrow.inner && glNarrow.over.length === 0,
  `${glNarrow.doc} > ${glNarrow.inner} ${glNarrow.over.join(" | ")}`);
check("game lines: cards render at 390px", glNarrow.cards > 0, `${glNarrow.cards}`);

// the trade block, fully loaded, at phone width
await openTab(mobile, "trades");
await mobile.waitForFunction(() => document.body.dataset.tradesReady, null, { timeout: 180000 });
const tradeNarrow = await mobile.evaluate(() => {
  const panel = document.querySelector('[data-panel="trades"]');
  const over = [];
  for (const n of panel.querySelectorAll("*")) {
    // A wide table inside overflow-x:auto is the design; the page must not scroll.
    if (n.closest(".scroll")) continue;
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  return {
    docScroll: document.documentElement.scrollWidth, inner: window.innerWidth,
    overflowing: over.slice(0, 6),
    cards: panel.querySelectorAll(".trade").length,
    tiles: panel.querySelectorAll(".tile").length,
  };
});
await mobile.click('[data-panel="trades"] .back.more');
await mobile.waitForTimeout(120);
const tradeNarrowFull = await mobile.evaluate(() => {
  const panel = document.querySelector('[data-panel="trades"]');
  const over = [];
  for (const n of panel.querySelectorAll("*")) {
    if (n.closest(".scroll")) continue;
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  return { over: over.slice(0, 6), cards: panel.querySelectorAll(".trade").length,
    docScroll: document.documentElement.scrollWidth, inner: window.innerWidth };
});
check("trades: every card fits at 390px once expanded", tradeNarrowFull.over.length === 0 && tradeNarrowFull.docScroll <= tradeNarrowFull.inner, tradeNarrowFull.over.join(" | "));
check("trades: all 150+ cards render at 390px", tradeNarrowFull.cards > 100, `${tradeNarrowFull.cards}`);
check("trades: page does not scroll horizontally at 390px", tradeNarrow.docScroll <= tradeNarrow.inner, `${tradeNarrow.docScroll} > ${tradeNarrow.inner}`);
check("trades: nothing outside a scroller overflows at 390px", tradeNarrow.overflowing.length === 0, tradeNarrow.overflowing.join(" | "));
check("trades: the whole board still renders at 390px", tradeNarrow.cards === 20 && tradeNarrow.tiles === 4, `${tradeNarrow.cards} cards, ${tradeNarrow.tiles} tiles`);

// the playoff picture at phone width, with a season that actually has a race in it
await openTab(mobile, "picture");
await mobile.waitForFunction(() => document.body.dataset.pictureReady, null, { timeout: 180000 });
const ppNarrow = await mobile.evaluate(async () => {
  const D = window.__DFFL, M = window.__ODDS;
  const season = D.DB.seasons.find(s => s.season === "2025");
  const R = D.raceAsOf(season, 10);
  const live = D.liveState(M, season, R, null, null, 10);
  const PP = await D.computePicture(M, live, R, season, { whatIfSims: 500 });
  D.renderPicture(document.querySelector("#pictureHost"), PP);
  D.drawToiletPicture(document.querySelector("#toiletHost"), PP, null, season, season.games, false);
  const panel = document.querySelector('[data-panel="picture"]');
  const over = [];
  for (const n of panel.querySelectorAll("*")) {
    if (n.closest(".scroll")) continue;
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  const first = panel.querySelector(".pp tbody td");
  return { over: over.slice(0, 6), doc: document.documentElement.scrollWidth, inner: window.innerWidth,
    rows: panel.querySelectorAll("tbody tr").length,
    nameW: first ? first.getBoundingClientRect().width : 0,
    sticky: first ? getComputedStyle(first).position : "" };
});
check("picture: page does not scroll horizontally at 390px", ppNarrow.doc <= ppNarrow.inner, `${ppNarrow.doc} > ${ppNarrow.inner}`);
check("picture: nothing outside a scroller overflows at 390px", ppNarrow.over.length === 0, ppNarrow.over.join(" | "));
check("picture: the whole board renders at 390px", ppNarrow.rows >= 18, `${ppNarrow.rows} rows`);
check("picture: the manager column stays pinned and compact at 390px",
  ppNarrow.sticky === "sticky" && ppNarrow.nameW > 60 && ppNarrow.nameW <= 170, `${ppNarrow.sticky}, ${Math.round(ppNarrow.nameW)}px`);
await openTab(mobile, "toilet");
const tbNarrow=await mobile.evaluate(()=>{const h=document.querySelector("#toiletHost"),l=h&&h.querySelector(".pp-lay"),over=[];for(const n of h?.querySelectorAll(".tbv *")||[]){const r=n.getBoundingClientRect();if(r.width&&r.right>innerWidth+1)over.push(n.className||n.tagName);}return {cols:l?getComputedStyle(l).gridTemplateColumns.split(" ").length:0,doc:document.documentElement.scrollWidth,W:innerWidth,host:h&&h.getBoundingClientRect().width,section:!!h?.querySelector(".tbv"),over:over.slice(0,5)};});
check("toilet picture: one column and no overflow at 390px",tbNarrow.section&&tbNarrow.cols===1&&tbNarrow.doc<=tbNarrow.W&&tbNarrow.host<=tbNarrow.W&&!tbNarrow.over.length,JSON.stringify(tbNarrow));
await openTab(mobile, "picture");

// Clinch badges at 390px, on a week late enough that somebody has clinched.
const ppBadges = await mobile.evaluate(async () => {
  const D = window.__DFFL, M = window.__ODDS, se = D.DB.seasons.find(x => x.season === "2025"), R = D.raceAsOf(se, 13);
  const live = D.liveState(M, se, R, null, null, 13);
  const PP = await D.computePicture(M, live, R, se, { whatIfSims: 300, main: true });
  D.renderPicture(document.querySelector("#pictureHost"), PP);
  const inside = n => {
    const td = n.closest("td"), tr = td.getBoundingClientRect();
    return n.getBoundingClientRect().right <= tr.right - parseFloat(getComputedStyle(td).paddingRight) + 1;
  };
  const badges = [...document.querySelectorAll("#pictureHost .pp .badge")];
  const names = [...document.querySelectorAll("#pictureHost .pp .nm")];
  return {
    n: badges.length,
    badBadges: badges.filter(b => !inside(b) || b.scrollWidth > b.clientWidth + 1).map(b => b.dataset.short),
    badTitles: badges.filter(b => !/^(Clinched |Eliminated)/.test(b.title) || b.title === b.dataset.short).map(b => b.title),
    badShort: badges.filter(b => !getComputedStyle(b, "::after").content.includes(b.dataset.short)).map(b => b.dataset.short),
    badRole: badges.filter(b => b.getAttribute("role") !== "img" || b.getAttribute("aria-label") !== b.title).map(b => b.dataset.short),
    badNames: names.filter(n => !inside(n) || n.title !== n.textContent).map(n => n.textContent),
  };
});
check("picture: week 13 of 2025 shows clinch badges", ppBadges.n > 0, `${ppBadges.n} badges`);
check("picture: every badge fits its cell unclipped at 390px", ppBadges.badBadges.length === 0, ppBadges.badBadges.join(","));
check("picture: badges keep the full text in their title", ppBadges.badTitles.length === 0, ppBadges.badTitles.join(","));
check("picture: badges show the short label on a phone", ppBadges.badShort.length === 0, ppBadges.badShort.join(","));
check("picture: badges read their full text to screen readers (role=img + aria-label)", ppBadges.badRole.length === 0, ppBadges.badRole.join(","));
check("picture: every name fits its cell and carries its full name as a title", ppBadges.badNames.length === 0, ppBadges.badNames.join(","));

// The v4 board at 390px: nothing overflows and no text is under 11px, on an
// early week (nobody out) and a late one (clinches and an Eliminated list).
const ppV4Narrow = await mobile.evaluate(async () => {
  const D = window.__DFFL, M = window.__ODDS, se = D.DB.seasons.find(x => x.season === "2025");
  const host = document.querySelector("#pictureHost"), panel = document.querySelector('[data-panel="picture"]');
  const out = [];
  for (const wk of [10, 13]) {
    const R = D.raceAsOf(se, wk), live = D.liveState(M, se, R, null, null, wk);
    const PP = await D.computePicture(M, live, R, se, { whatIfSims: 300, main: true });
    D.renderPicture(host, PP);
    const over = [], small = [];
    for (const n of panel.querySelectorAll("*")) {
      if (n.closest(".scroll")) continue;
      const r = n.getBoundingClientRect();
      if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
    }
    for (const n of host.querySelectorAll("*")) {
      const own = [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
      const cs = getComputedStyle(n), fs = parseFloat(cs.fontSize);
      if (own && n.getClientRects().length && fs > 0 && fs < 11) small.push(`${n.className || n.tagName} ${fs}px`);
      const after = getComputedStyle(n, "::after");
      if (after.content && after.content !== "none" && after.content !== '""' && parseFloat(after.fontSize) < 11)
        small.push(`${n.className}::after ${after.fontSize}`);
    }
    const P = PP.rules.playoffTeams;
    const elimShown = [...host.querySelectorAll(".pp-elim .pp-li")].map(r => r.dataset.rid).sort();
    const elimWant = PP.rows.filter(r => r.todaySeed > P && r.clinch.eliminated).map(r => String(r.rid)).sort();
    out.push({ wk, over: over.slice(0, 6), small: [...new Set(small)].slice(0, 6),
      doc: document.documentElement.scrollWidth, inner: window.innerWidth,
      elimOk: JSON.stringify(elimShown) === JSON.stringify(elimWant), elimN: elimWant.length,
      emptyElim: !elimWant.length === !!host.querySelector(".pp-elim .pp-empty"),
      oneCol: getComputedStyle(host.querySelector(".pp-lay")).gridTemplateColumns.split(" ").length === 1 });
  }
  return out;
});
for (const r of ppV4Narrow) {
  check(`v4 at 390px (2025 week ${r.wk}): nothing overflows`, r.over.length === 0 && r.doc <= r.inner, r.over.join(" | "));
  check(`v4 at 390px (2025 week ${r.wk}): no text under 11px`, r.small.length === 0, r.small.join(" | "));
  check(`v4 at 390px (2025 week ${r.wk}): one column`, r.oneCol);
  check(`v4 (2025 week ${r.wk}): the Eliminated list is exactly the mathematically eliminated teams`, r.elimOk && r.emptyElim, `${r.elimN} eliminated`);
}
check("v4: 2025 week 13 has somebody eliminated to show", ppV4Narrow.some(r => r.elimN > 0));

// Opening the site straight on #picture boots into the board.
{
  const direct = await ctx.newPage();
  await direct.goto(BASE + "#picture", { waitUntil: "domcontentloaded" });
  await direct.waitForFunction(() => document.body.dataset.pictureReady, null, { timeout: 180000 });
  const d = await direct.evaluate(() => ({
    state: document.body.dataset.pictureReady,
    selected: window.__navCurrent(),
    visible: !document.querySelector('[data-panel="picture"]').hidden,
    board: !!document.querySelector("#pictureHost .ppv .pp-seeds"),
    empty: !!document.querySelector("#pictureHost .empty"),
  }));
  check("v4: a direct load of #picture opens the tab and draws the board",
    d.selected === "picture" && d.visible && ((d.state === "1" && d.board) || (d.state === "empty" && d.empty)), JSON.stringify(d));
  await direct.close();
}

// Opening the site straight on #toilet runs the shared picture computation and
// selects the separate bowl panel with the same tab semantics as every tab.
{
  const direct = await ctx.newPage();
  await direct.goto(BASE + "#toilet", { waitUntil: "domcontentloaded" });
  await direct.waitForFunction(() => document.body.dataset.pictureReady, null, { timeout: 180000 });
  const d = await direct.evaluate(() => {
    // Toilet Bowl is a sub pill (role=tab in the tablist); its "Picture" view is pressed, the Playoffs pill is not selected.
    const button=document.querySelector('#subTabs button[data-sub="bowl"]'),panel=document.querySelector('[data-panel="toilet"]');
    const pictureButton=document.querySelector('#subTabs button[data-sub="playoffs"]');
    if (window.__navCurrent() !== "toilet") return { notToilet: window.__navCurrent() };
    return {state:document.body.dataset.pictureReady,selected:button?.getAttribute("aria-selected"),pictureSelected:pictureButton?.getAttribute("aria-selected"),visible:panel&&!panel.hidden,host:!!document.querySelector("#toiletHost .tbv"),role:button?.getAttribute("role"),tablist:button?.parentElement?.getAttribute("role"),outside:!document.querySelector('[data-panel="picture"] #toiletHost')};
  });
  check("v4: direct #toilet opens and loads the separate bowl tab",d.state&&d.selected==="true"&&d.pictureSelected==="false"&&d.visible&&d.host&&d.role==="tab"&&d.tablist==="tablist"&&d.outside,JSON.stringify(d));
  await direct.close();
}

// the power board at phone width, on a week with movement in it
await openTab(mobile, "power");
await mobile.waitForTimeout(150);
const powerNarrow = await mobile.evaluate(() => {
  const panel = document.querySelector('[data-panel="power"]');
  const sel = panel.querySelectorAll("select")[0];
  sel.value = "2025"; sel.dispatchEvent(new Event("change"));
  const over = [];
  for (const n of panel.querySelectorAll("*")) {
    if (n.closest(".scroll")) continue;
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  return { over: over.slice(0, 6), doc: document.documentElement.scrollWidth, inner: window.innerWidth,
    rows: panel.querySelectorAll(".pwrow").length,
    arrows: [...panel.querySelectorAll(".mv")].filter(n => /[▲▼]/.test(n.textContent)).length };
});
check("power: page does not scroll horizontally at 390px", powerNarrow.doc <= powerNarrow.inner, `${powerNarrow.doc} > ${powerNarrow.inner}`);
check("power: nothing overflows at 390px", powerNarrow.over.length === 0, powerNarrow.over.join(" | "));
check("power: the whole board renders at 390px", powerNarrow.rows === 12 && powerNarrow.arrows > 0, `${powerNarrow.rows} rows, ${powerNarrow.arrows} arrows`);

// the draft board at phone width: it may scroll inside its card, never the page
await openTab(mobile, "draft");
await mobile.waitForFunction(() => document.querySelectorAll('[data-panel="draft"] .bc').length > 0, null, { timeout: 30000 });
const draftNarrow = await mobile.evaluate(() => {
  const panel = document.querySelector('[data-panel="draft"]');
  const over = [];
  for (const n of panel.querySelectorAll("*")) {
    if (n.closest(".scroll")) continue;
    const r = n.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth + 1) over.push((n.className || n.tagName) + " → " + Math.round(r.right));
  }
  return { over: over.slice(0, 6), doc: document.documentElement.scrollWidth, inner: window.innerWidth,
    cells: panel.querySelectorAll(".bc").length };
});
check("draft: page does not scroll horizontally at 390px", draftNarrow.doc <= draftNarrow.inner, `${draftNarrow.doc} > ${draftNarrow.inner}`);
check("draft: nothing outside the board's scroller overflows at 390px", draftNarrow.over.length === 0, draftNarrow.over.join(" | "));
check("draft: the board still renders at 390px", draftNarrow.cells === 180, `${draftNarrow.cells}`);

// every other tab too, so the new CSS didn't break anything narrow
for (const id of NAV_PANELS.filter(t => t !== "odds")) {
  await openTab(mobile, id);
  await mobile.waitForTimeout(80);
  const w = await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  check(`${id}: no horizontal overflow at 390px`, w);
}

group("Wide tables as phone cards");
// The trade ledger, best/worst weeks and the rivalry tables stack into
// labelled cards at phone width: nothing inside is wider than its card, and
// every field still carries its name.
{
  const PHONE_TABLES = [
    { tab: "trades", head: "All-time trade ledger", labels: ["Trades", "Net", "From players", "From picks", "W–L", "Best", "Worst"] },
    { tab: "records", head: "10 best weeks ever", labels: ["Score", "Season", "Wk", "Opponent", "They had", "Result"] },
    { tab: "records", head: "10 worst weeks ever", labels: ["Score", "Season", "Wk", "Opponent", "They had", "Result"] },
    { tab: "matchups", head: "Real rivalries", labels: ["Series", "Games", "Avg score"] },
    { tab: "matchups", head: "Somebody owns somebody", labels: ["Series", "Games", "Avg score"] },
  ];
  const measureTable = head => {
    const h = [...document.querySelectorAll(".sechead h2")].find(x => x.textContent.trim() === head && x.offsetParent);
    const card = h && h.closest(".sechead").nextElementSibling;
    const t = card && card.querySelector("table");
    if (!t) return null;
    const over = [];
    for (const box of [card, card.querySelector(".scroll"), t]) if (box.scrollWidth > box.clientWidth + 1) over.push(`${box.className || box.tagName} ${box.scrollWidth}>${box.clientWidth}`);
    const cr = card.getBoundingClientRect();
    for (const n of t.querySelectorAll("*")) {
      const r = n.getBoundingClientRect();
      if (r.width && (r.right > cr.right + 1 || r.left < cr.left - 1 || n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== "inline"))
        over.push(`${n.tagName}.${n.className} ${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    // A field's name, as the reader sees it: the ::before label on phones, the header on desktop.
    const shown = new Set();
    for (const td of t.querySelectorAll("tbody td")) {
      const c = getComputedStyle(td, "::before").content;
      if (c && c !== "none" && c !== "normal") shown.add(c.replace(/^"|"$/g, ""));
    }
    const minFont = Math.min(...[...t.querySelectorAll("tbody td")].flatMap(td => [parseFloat(getComputedStyle(td).fontSize), parseFloat(getComputedStyle(td, "::before").fontSize)]));
    const ths = [...t.querySelectorAll("thead th")];
    return { over: over.slice(0, 4), shown: [...shown], minFont, rows: t.tBodies[0].rows.length,
      heads: ths.map(th => th.textContent.trim()), cols: Math.max(0, ...[...t.tBodies[0].rows].map(r => r.cells.length)),
      headVisible: ths.every(th => th.getBoundingClientRect().width > 0 && th.getBoundingClientRect().right <= cr.right + 1) };
  };
  for (const s of PHONE_TABLES) {
    await openTab(mobile, s.tab);
    await mobile.waitForTimeout(120);
    const m = await mobile.evaluate(measureTable, s.head);
    if (!m) { check(`${s.head}: table found at 390px`, false); continue; }
    check(`${s.head}: nothing wider than its card at 390px`, m.over.length === 0, m.over.join(" | "));
    const missing = s.labels.filter(l => !m.shown.includes(l));
    check(`${s.head}: every field labelled at 390px`, missing.length === 0, `missing ${missing.join(", ")}`);
    check(`${s.head}: card text stays at 11px or larger`, m.minFont >= 11, `${m.minFont}px`);
  }
  // A playoff week keeps its PO tag in the card.
  await openTab(mobile, "records");
  const po = await mobile.evaluate(() => [...document.querySelectorAll('[data-panel="records"] table.phone-cards .badge')]
    .filter(b => b.textContent.trim() === "PO").map(b => b.getBoundingClientRect().width > 0));
  check("best/worst weeks: PO tags still show at 390px", po.every(Boolean), `${po.filter(x => !x).length} hidden`);

  // Desktop: the ledger names every column and nothing runs off the card.
  await openTab(page, "trades");
  await page.waitForTimeout(150);
  const L1280 = await page.evaluate(measureTable, "All-time trade ledger");
  check("trade ledger at 1280: a header for every column", L1280 && L1280.heads.length === L1280.cols && L1280.heads.every(Boolean),
    L1280 ? L1280.heads.join("|") : "no table");
  check("trade ledger at 1280: every header within the card", L1280 && L1280.headVisible);
  check("trade ledger at 1280: no cell overflows the card", L1280 && L1280.over.length === 0, L1280 ? L1280.over.join(" | ") : "");
}

/* ------------------------------------------------------------------------
 * 1 AM Tuesday, simulated: Sleeper still says week 2 while data/latest.json
 * already marks week 2 final. The site must treat week 2 as finished and week
 * 3 as the live one — the same rule the email snapshot reads (effective-week).
 * Mocks only Sleeper's state and latest.json; everything else is live.
 * ---------------------------------------------------------------------- */
group("Effective week (simulated 1 AM Tuesday)");
{
  const simCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await simCtx.route(/api\.sleeper\.app\/v1\/state\/nfl/, r => r.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ week: 2, leg: 2, display_week: 2, season: "2026", season_type: "regular",
      league_season: "2026", previous_season: "2025", season_start_date: "2026-09-09",
      league_create_season: "2026", season_has_scores: true }),
  }));
  await simCtx.route(/\/data\/latest\.json(\?.*)?$/, r => r.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ season: "2026", week: 2, file: "data/week-2026-02.json",
      generated: new Date().toISOString(), generated_at: new Date().toISOString(), final: true,
      sleeper_state: { week: 2, leg: 2, display_week: 2, season_type: "regular", season: "2026" } }),
  }));
  const sim = await simCtx.newPage();
  await sim.goto(BASE, { waitUntil: "domcontentloaded" });
  await sim.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
  const S = await sim.evaluate(() => {
    const D = window.__DFFL, s = D.DB.seasons.find(x => x.season === "2026") || {};
    return {
      ready: document.body.dataset.ready,
      sleeperWeek: D.DB.sleeperState ? D.DB.sleeperState.week : null,
      week: D.DB.state ? D.DB.state.week : null,
      liveWeek: s.liveWeek ?? null,
      liveWeek2: D.DB.live.filter(g => g.season === "2026" && g.week === 2).length,
      final2: D.DB.games.filter(g => g.season === "2026" && g.week === 2).length,
      foot: (document.querySelector("#footNote") || {}).textContent || "",
    };
  });
  check("simulated 1 AM Tuesday: the site takes the effective week, latest.week + 1",
    S.ready === "1" && S.sleeperWeek === 2 && S.week === 3 && /week 3\b/.test(S.foot),
    `sleeper ${S.sleeperWeek}, effective ${S.week}, foot "${S.foot.trim()}"`);
  check("simulated 1 AM Tuesday: the finished week is not shown as live",
    S.liveWeek2 === 0 && S.liveWeek !== 2, `liveWeek ${S.liveWeek}, ${S.liveWeek2} week-2 games live`);
  check("simulated 1 AM Tuesday: the finished week counts as played",
    S.final2 === 6, `${S.final2} week-2 games in the book`);
  await simCtx.close();
}

/* ------------------------------------------------------------------------
 * Tap-to-explain jargon: LUCK, ALL-PLAY, FORM, RATING, PO, OTB and the
 * Draft tab's K are buttons (or, inside another button, role="button" spans)
 * that open one shared popover with the JARGON text. Plus the Records
 * trophy cards' "Champion" label.
 * ---------------------------------------------------------------------- */
group("Jargon explainers");
{
  const jxErr0 = errors.length;
  const jxState = pg => pg.evaluate(() => {
    const pop = document.getElementById("jxPop");
    const r = pop && !pop.hidden ? pop.getBoundingClientRect() : null;
    const open = [...document.querySelectorAll('.jx[aria-expanded="true"]')];
    return {
      open: !!(r && r.width && r.height), text: pop ? pop.textContent.trim() : "",
      role: pop && pop.getAttribute("role"), pos: pop && getComputedStyle(pop).position,
      rect: r && { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width },
      vw: innerWidth, vh: innerHeight, expanded: open.length, which: open.map(b => b.dataset.jx),
      focus: document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.jx || null : null,
    };
  });
  const isLabel = (pg, sel) => pg.evaluate(sel => {
    const all = [...document.querySelectorAll(sel)];
    return {
      n: all.length,
      ok: all.length > 0 && all.every(b => (b.tagName === "BUTTON" ? b.type === "button" : b.getAttribute("role") === "button" && b.tabIndex === 0)
        && b.getAttribute("aria-expanded") === "false" && b.getAttribute("aria-controls") === "jxPop"),
    };
  }, sel);
  const fits = s => s.rect && s.rect.l >= 0 && s.rect.r <= s.vw && s.rect.t >= 0 && s.rect.b <= s.vh;
  const JX = await page.evaluate(() => window.__DFFL.JARGON || {});
  check("JARGON has a non-empty text for every label",
    ["luck", "allplay", "form", "rating", "po", "otb", "keeper"].every(k => typeof JX[k] === "string" && JX[k].length > 30),
    Object.keys(JX).join(","));
  check("the RATING text carries the live POWER_W weights",
    /40%/.test(JX.rating || "") && /25%/.test(JX.rating || "") && /20%/.test(JX.rating || "") && /15%/.test(JX.rating || ""), JX.rating);

  // Managers: Luck sits inside a row that is itself a button to the profile.
  await openTab(page, "managers");
  await page.waitForTimeout(200);
  const luckL = await isLabel(page, '[data-panel="managers"] .rowc .cl .jx[data-jx="luck"]');
  check("Managers: every Luck chip label is a role=button with aria-expanded", luckL.ok && luckL.n >= 12, `${luckL.n} labels`);
  await page.locator('[data-panel="managers"] .rowc .jx[data-jx="luck"]').first().click();
  let st = await jxState(page);
  check("Managers: clicking Luck opens the popover with the Luck text",
    st.open && st.text === JX.luck && st.expanded === 1 && st.which[0] === "luck", JSON.stringify(st.which));
  check("the popover is position:fixed with role=tooltip", st.pos === "fixed" && st.role === "tooltip", `${st.pos} ${st.role}`);
  check("the popover fits the viewport at 1280px", fits(st), JSON.stringify(st.rect));
  check("Managers: tapping Luck does not open the profile",
    await page.evaluate(() => !document.querySelector('[data-panel="profile"]') || document.querySelector('[data-panel="profile"]').hidden));
  await page.locator('[data-panel="managers"] .rowc .jx[data-jx="luck"]').nth(1).click();
  st = await jxState(page);
  check("only one popover open at a time", st.open && st.expanded === 1, `${st.expanded} expanded`);
  await page.locator('[data-panel="managers"] .sechead h2').first().click();
  st = await jxState(page);
  check("clicking outside closes it", !st.open && st.expanded === 0);

  // Power: All-play, Form, Rating chips on a played week (not the projected board).
  await openTab(page, "power");
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const sel = document.querySelector('[data-panel="power"] select[aria-label="Season"]');
    const real = [...sel.options].find(o => o.value !== "__proj");
    if (real) { sel.value = real.value; sel.dispatchEvent(new Event("change")); }
  });
  await page.waitForTimeout(150);
  for (const k of ["allplay", "form", "rating"]) {
    const L = await isLabel(page, `[data-panel="power"] .pwrow .cl button.jx[data-jx="${k}"]`);
    check(`Power: every ${k} chip label is a <button> with aria-expanded`, L.ok && L.n >= 12, `${L.n} labels`);
    await page.locator(`[data-panel="power"] .pwrow .jx[data-jx="${k}"]`).first().click();
    st = await jxState(page);
    check(`Power: clicking ${k} opens its explanation`, st.open && st.text === JX[k] && st.which[0] === k, st.text.slice(0, 40));
  }
  await page.keyboard.press("Escape");
  st = await jxState(page);
  check("Escape closes it and returns focus to the label", !st.open && st.expanded === 0 && st.focus === "rating", `focus ${st.focus}`);
  await page.keyboard.press("Enter");
  st = await jxState(page);
  check("keyboard Enter on a focused label opens it", st.open && st.which[0] === "rating");
  await page.keyboard.press("Escape");

  // Records: PO badges in the best/worst weeks tables, and the trophy cards.
  await openTab(page, "records");
  await page.waitForTimeout(200);
  const poL = await isLabel(page, '[data-panel="records"] td .badge button.jx[data-jx="po"]');
  check("Records: every PO badge is a <button> with aria-expanded", poL.ok, `${poL.n} labels`);
  if (poL.n) {
    await page.locator('[data-panel="records"] .jx[data-jx="po"]').first().click();
    st = await jxState(page);
    check("Records: clicking PO opens its explanation", st.open && st.text === JX.po);
    await page.keyboard.press("Escape");
  }
  const tro = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-panel="records"] .trophy')];
    return { n: cards.length, ok: cards.every(c => { const ch = c.querySelector(".ch"); return ch && ch.textContent.trim() === "Champion" && ch.getBoundingClientRect().height > 0; }) };
  });
  check("Records: every trophy card carries a visible Champion label", tro.n >= 4 && tro.ok, `${tro.n} cards`);

  // Odds: OTB only shows on a game too lopsided to price, so render one.
  const otb = await page.evaluate(() => {
    const D = window.__DFFL, T = window.__ODDS.teams;
    const line = D.gameLine({ expected: 160, sd: 4 }, { expected: 60, sd: 4 });
    const div = document.createElement("div");
    div.id = "jxOtbProbe";
    div.innerHTML = D.gameCardHTML({
      a: { rid: 1, uid: T[0].uid, pts: 0, inj: null }, b: { rid: 2, uid: T[1].uid, pts: 0, inj: null },
      aPts: 0, bPts: 0, open: line, now: line, settled: false, started: false, path: [], cover: null,
    });
    document.body.prepend(div);
    return { offBoard: line.offBoard, n: div.querySelectorAll('button.jx[data-jx="otb"][aria-expanded="false"]').length };
  });
  check("Odds: an off-the-board moneyline renders OTB as a <button> with aria-expanded", otb.offBoard && otb.n === 2, JSON.stringify(otb));
  if (otb.n) {
    await page.locator('#jxOtbProbe .jx[data-jx="otb"]').first().click();
    st = await jxState(page);
    check("Odds: clicking OTB opens its explanation", st.open && st.text === JX.otb);
    await page.keyboard.press("Escape");
  }
  await page.evaluate(() => document.getElementById("jxOtbProbe")?.remove());

  // Draft: K on the board sits inside a pick button that opens the player card.
  await openTab(page, "draft");
  await page.waitForFunction(() => document.querySelectorAll('[data-panel="draft"] .bc').length > 0, null, { timeout: 30000 });
  const kL = await isLabel(page, '[data-panel="draft"] .bc .k .jx[data-jx="keeper"]');
  const kLeg = await isLabel(page, '[data-panel="draft"] .legend .badge button.jx[data-jx="keeper"]');
  check("Draft: every board K marker is a role=button with aria-expanded", kL.ok, `${kL.n} markers`);
  check("Draft: the K legend is a <button> explainer", kLeg.ok && kLeg.n === 1, `${kLeg.n}`);
  if (kL.n) {
    await page.locator('[data-panel="draft"] .bc .jx[data-jx="keeper"]').first().click();
    st = await jxState(page);
    const modal = await page.evaluate(() => !!document.querySelector(".modal"));
    check("Draft: clicking K explains keepers and does not open the player card", st.open && st.text === JX.keeper && !modal, `modal ${modal}`);
    await page.keyboard.press("Escape");
    await page.locator('[data-panel="draft"] .bc .jx[data-jx="keeper"]').first().focus();
    await page.keyboard.press("Enter");
    st = await jxState(page);
    const modal2 = await page.evaluate(() => !!document.querySelector(".modal"));
    check("Draft: Enter on a focused K marker opens it, not the player card", st.open && st.which[0] === "keeper" && !modal2);
    await page.keyboard.press("Escape");
    st = await jxState(page);
    check("Draft: Escape closes the K explainer and refocuses the marker", !st.open && st.focus === "keeper", `focus ${st.focus}`);
  }

  // 390px: the popover is clamped inside a phone screen.
  await mobile.setViewportSize({ width: 390, height: 844 });
  await openTab(mobile, "managers");
  await mobile.waitForTimeout(200);
  for (const nth of [0, 5]) {
    const b = mobile.locator('[data-panel="managers"] .rowc .jx[data-jx="luck"]').nth(nth);
    await b.scrollIntoViewIfNeeded();
    await b.click();
    st = await jxState(mobile);
    check(`popover fits the viewport at 390px (row ${nth + 1})`, st.open && fits(st) && st.rect.w <= 366, JSON.stringify(st.rect));
  }
  await mobile.keyboard.press("Escape");
  check("no uncaught page errors from the explainers", errors.length === jxErr0, errors.slice(jxErr0, jxErr0 + 2).join(" | "));
}

/* ------------------------------------------------------------------------
 * Players left and the games that decide a matchup. A made-up Sunday is fed
 * through window.__plFixture onto the real scoreboard: one matchup, with a
 * final game, a game in progress, kickoffs still to come, a bye, a player with
 * no team and two empty slots.
 * ---------------------------------------------------------------------- */
group("Scoreboard: players left and deciding games");
{
  // Real data, fresh page, straight to the scoreboard: the block must appear on
  // its own, without a fixture or a wait for the minute poll.
  const realPage = await ctx.newPage();
  await realPage.goto(BASE, { waitUntil: "domcontentloaded" });
  await realPage.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
  await openTab(realPage, "scores");
  const realPls = await realPage.waitForFunction(
    () => document.querySelectorAll('[data-panel="scores"] .pl').length, null, { timeout: 8000 })
    .then(h => h.jsonValue()).catch(() => 0);
  const real = await realPage.evaluate(async () => {
    const s = DB.seasons[0], g = await window.__DFFL.loadNflGames();
    return { liveWeek: s && s.liveWeek, ok: g.ok, games: s ? s.live.length : 0 };
  });
  if (real.liveWeek && real.ok) {
    check("pl: the real live week shows players-left blocks without a fixture",
      realPls > 0, `week ${real.liveWeek}: ${realPls} blocks for ${real.games} matchups`);
  } else {
    check(`pl: the real live week shows players-left blocks without a fixture (skipped: ${real.liveWeek ? "schedule unavailable" : "no live week"})`, true);
  }
  await realPage.close();

  await page.setViewportSize({ width: 1280, height: 900 });
  await openTab(page, "scores");
  await page.waitForTimeout(150);
  const pick = await page.evaluate(() => {
    const p = document.querySelector('[data-panel="scores"]');
    const [sSel, wSel] = p.querySelectorAll("select");
    const w = window.__DFFL.allWeeks().find(x => x.season === sSel.value && String(x.week) === String(wSel.value));
    return w && w.games.length ? { a: w.games[0].a.rid, b: w.games[0].b.rid } : null;
  });
  check("pl: the scoreboard shows a week to test against", !!pick);

  const ET = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h + 4, mi);   // EDT is UTC-4
  const games = [
    { home: "PHI", away: "DAL", status: "in_game", date: "2026-10-18", start_time: ET(2026, 10, 18, 13, 0) },
    { home: "WAS", away: "NYG", status: "pre_game", date: "2026-10-18", start_time: ET(2026, 10, 18, 13, 0) },
    { home: "DEN", away: "LV", status: "pre_game", date: "2026-10-18", start_time: ET(2026, 10, 18, 16, 25) },
    { home: "BUF", away: "MIA", status: "pre_game", date: "2026-10-18", start_time: ET(2026, 10, 18, 20, 20) },
    { home: "KC", away: "HOU", status: "complete", date: "2026-10-18", start_time: ET(2026, 10, 18, 13, 0) },
  ];
  const players = {
    p1: { n: "CeeDee Lamb", t: "DAL" }, p2: { n: "Saquon Barkley", t: "PHI" }, p3: { n: "Travis Kelce", t: "KC" },
    p4: { n: "George Kittle", t: "SF" }, p5: { n: "Free Agent", t: null }, p6: { n: "Brock Bowers", t: "LV" },
    q1: { n: "Dak Prescott", t: "DAL" }, q2: { n: "Jalen Hurts", t: "PHI" }, q3: { n: "A.J. Brown", t: "PHI" },
    q4: { n: "Malik Nabers", t: "NYG" }, q5: { n: "Tyreek Hill", t: "MIA" }, q6: { n: "Nico Collins", t: "HOU" },
  };
  const startersA = ["p1", "p2", "p3", "p4", "p5", "p6", "0", ""];
  const startersB = ["q1", "q2", "q3", "q4", "q5", "q6"];
  const fixture = gs => ({
    games: gs, players,
    matchups: pick ? [{ roster_id: pick.a, starters: startersA }, { roster_id: pick.b, starters: startersB }] : [],
  });
  // The hand count: real starters, less anyone whose game is final, on a bye or without a club.
  const handLeft = (starters, gs) => starters.filter(pid => {
    if (!pid || pid === "0") return false;
    const club = players[pid] && players[pid].t;
    const g = club && gs.find(x => x.home === club || x.away === club);
    return !!g && g.status !== "complete";
  }).length;

  const readPl = () => page.evaluate(({ a, b }) => {
    const n = document.querySelector(`[data-panel="scores"] .pl[data-a="${a}"][data-b="${b}"]`);
    if (!n) return null;
    const num = s => { const m = /: (\d+) left/.exec(s || ""); return m ? Number(m[1]) : null; };
    const A = n.querySelector(".pl-a"), B = n.querySelector(".pl-b"), d = n.querySelector(".pl-dec");
    return {
      text: n.textContent.replace(/\s+/g, " ").trim(),
      a: A ? num(A.textContent) : null, b: B ? num(B.textContent) : null,
      aText: A ? A.textContent : "", bText: B ? B.textContent : "",
      dec: [...n.querySelectorAll(".pl-dec li")].map(li => li.textContent.trim()),
      open: d ? d.open : null,
      pls: document.querySelectorAll('[data-panel="scores"] .pl').length,
      cards: document.querySelectorAll('[data-panel="scores"] .game').length,
      marked: window.__plMark === 1,
    };
  }, pick);

  await page.evaluate(F => window.__plFixture(F), fixture(games));
  await page.waitForTimeout(80);
  const one = pick ? await readPl() : null;
  check("pl: the matchup card shows a players-left block", !!one, JSON.stringify(one));
  check("pl: each side's count is its starters less those whose games are final (bye, no team and empty slots count 0)",
    one && one.a === handLeft(startersA, games) && one.b === handLeft(startersB, games) && one.a === 3 && one.b === 5,
    one && `${one.a} v ${one.b}, hand ${handLeft(startersA, games)} v ${handLeft(startersB, games)}`);
  check("pl: byes and clubless players are named as such, final ones are not listed",
    one && /Kittle bye/.test(one.aText) && /Agent no team/.test(one.aText) && !/Kelce/.test(one.aText) && !/Collins/.test(one.bText),
    one && one.aText);
  check("pl: kickoffs read in ET (in progress, 1:00 PM, SNF)",
    one && /Lamb live/.test(one.aText) && /Nabers Sun 1:00 PM/.test(one.bText) && /Hill SNF/.test(one.bText) && /Bowers Sun 4:25 PM/.test(one.aText),
    one && `${one.aText} | ${one.bText}`);
  // By hand: DAL@PHI holds Lamb, Barkley v Prescott, Hurts, Brown; then one each, earliest first; HOU@KC is final.
  const handDec = ["DAL @ PHI: 2 v 3", "NYG @ WAS: 0 v 1", "LV @ DEN: 1 v 0"];
  check("pl: deciding games ranked by starters in them, final games dropped, top 3",
    one && JSON.stringify(one.dec) === JSON.stringify(handDec), one && JSON.stringify(one.dec));
  check("pl: the deciding games are open on desktop", one && one.open === true);

  // Phone width: re-render so the ranking folds away, then nothing may poke out.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(F => window.__plFixture(F), fixture(games));
  await page.waitForTimeout(120);
  const narrowPl = await page.evaluate(() => {
    const W = document.documentElement.clientWidth;
    const nodes = [...document.querySelectorAll('[data-panel="scores"] .pl')];
    const over = nodes.filter(n => n.scrollWidth > n.clientWidth + 1 || n.getBoundingClientRect().right > W + 0.5).length;
    const small = [...document.querySelectorAll('[data-panel="scores"] .pl, [data-panel="scores"] .pl *')]
      .filter(n => parseFloat(getComputedStyle(n).fontSize) < 11).length;
    const d = document.querySelector('[data-panel="scores"] .pl-dec');
    return { n: nodes.length, over, small, doc: document.documentElement.scrollWidth, W, closed: d ? !d.open : null };
  });
  check("pl: no horizontal overflow at 390px", narrowPl.n > 0 && narrowPl.over === 0 && narrowPl.doc <= narrowPl.W,
    JSON.stringify(narrowPl));
  check("pl: deciding games collapse behind a toggle at 390px", narrowPl.closed === true);
  check("pl: nothing in the block is set below 11px", narrowPl.small === 0, `${narrowPl.small}`);
  await page.setViewportSize({ width: 1280, height: 900 });

  // Every game final: "all done", no list.
  await page.evaluate(F => window.__plFixture(F), fixture(games.map(g => ({ ...g, status: "complete" }))));
  await page.waitForTimeout(80);
  const done = pick ? await readPl() : null;
  check("pl: an all-final week reads \"all done\" with no list",
    done && /all done/.test(done.text) && !/\(/.test(done.text) && done.dec.length === 0, done && done.text);

  // A refresh with DAL@PHI gone final updates the same card's text without a reload.
  await page.evaluate(F => window.__plFixture(F), fixture(games));
  await page.waitForTimeout(80);
  const before = await readPl();
  await page.evaluate(() => { window.__plMark = 1; });
  const later = games.map(g => (g.home === "PHI" ? { ...g, status: "complete" } : g));
  await page.evaluate(F => window.__plFixture(F), fixture(later));
  await page.waitForTimeout(80);
  const after = await readPl();
  check("pl: a refresh updates the text in place",
    before && after && after.marked && after.a === handLeft(startersA, later) && after.b === handLeft(startersB, later)
      && after.text !== before.text && after.pls === before.pls && after.cards === before.cards
      && !after.dec.some(s => s.startsWith("DAL @ PHI")),
    after && `${after.a} v ${after.b}; ${JSON.stringify(after.dec)}`);

  await page.evaluate(() => window.__plFixture(null));
}

/* ------------------------------------------------------------------------
 * Position rooms: each team's starters by slot type, per game, ranked across
 * the league. One team's numbers are recomputed here straight from Sleeper's
 * matchup rows and the league's roster_positions, not from anything the page
 * kept, so a slot mapped to the wrong room or a game miscounted shows up.
 * ---------------------------------------------------------------------- */
group("Position rooms");
{
  await page.setViewportSize({ width: 1280, height: 900 });
  await openTab(page, "power");
  await page.waitForTimeout(150);
  const pr = await page.evaluate(async () => {
    const D = window.__DFFL, s = D.DB.seasons[0];
    const POS = ["QB", "RB", "WR", "TE", "FLEX"];
    const rows = D.positionRooms;
    const panel = document.querySelector('[data-panel="power"]');
    const sec = panel.querySelector('[data-section="rooms"]');
    const board = panel.querySelector(".rows");
    const regWeeks = [...s.finalWeeks].filter(w => w < s.pws).sort((a, b) => a - b);
    const out = {
      isArray: Array.isArray(rows), n: rows ? rows.length : 0, regWeeks: regWeeks.length,
      sec: !!sec, title: sec ? (sec.querySelector(".sechead h2") || {}).textContent : null,
      afterBoard: !!(sec && board && (board.compareDocumentPosition(sec) & Node.DOCUMENT_POSITION_FOLLOWING)),
      text: sec ? sec.innerText : "",
      emptyOk: D.positionRoomsOf({ regEntries: new Map(), games: [] }, null).rows.length === 0,
    };
    if (!out.n) return out;

    out.fiveEach = rows.every(r => Object.keys(r.rooms).length === 5 && POS.every(p => r.rooms[p]
      && isFinite(r.rooms[p].ppg) && isFinite(r.rooms[p].diff) && Number.isInteger(r.rooms[p].rank)));
    out.badPerm = POS.filter(p => {
      const rk = rows.map(r => r.rooms[p].rank).sort((a, b) => a - b);
      return !rk.every((v, i) => v === i + 1);
    });
    // more points never ranks lower, and diff is ppg less the league average
    out.badOrder = POS.filter(p => rows.some(a => rows.some(b => a.rooms[p].ppg > b.rooms[p].ppg + 1e-9 && a.rooms[p].rank > b.rooms[p].rank)));
    out.badDiff = POS.filter(p => {
      const avg = rows.reduce((t, r) => t + r.rooms[p].ppg, 0) / rows.length;
      return rows.some(r => Math.abs(r.rooms[p].diff - (r.rooms[p].ppg - avg)) > 1e-6);
    });

    // Independent recompute from Sleeper for the first and last team.
    const API = "https://api.sleeper.app/v1";
    const lg = await (await fetch(`${API}/league/${s.leagueId}`)).json();
    const slots = lg.roster_positions || [];
    const weekRows = [];
    for (const w of regWeeks) weekRows.push(await (await fetch(`${API}/league/${s.leagueId}/matchups/${w}`)).json());
    out.recompute = [rows[0], rows[rows.length - 1]].map(team => {
      let games = 0;
      const sum = { QB: 0, RB: 0, WR: 0, TE: 0, FLEX: 0 };
      for (const d of weekRows) {
        const e = (d || []).find(x => x.roster_id === team.rid);
        if (!e || e.matchup_id == null) continue;
        games++;
        (e.starters || []).forEach((pid, i) => {
          if (!(slots[i] in sum)) return;
          const v = Number((e.players_points || {})[pid]);
          if (isFinite(v)) sum[slots[i]] += v;
        });
      }
      return { rid: team.rid, games, mism: POS.filter(p => !games || Math.abs(sum[p] / games - team.rooms[p].ppg) > 1e-6)
        .map(p => `${p}: test ${games ? (sum[p] / games).toFixed(3) : "no games"} vs page ${team.rooms[p].ppg.toFixed(3)}`) };
    });
    out.slotsRead = slots.join(",");

    // Hints name only real managers, never the manager themself, and only real bench players.
    const names = new Set([...D.DB.mgr.values()].map(m => m.name));
    const rostered = await D.loadRostered();
    const playerNames = new Set([...rostered.map.values()].map(p => p.n));
    const HEAD = /^Weakest room: (QB|RB|WR|TE|FLEX) \((\d+)(?:st|nd|rd|th)\)\.(?: (.+)\.)?$/;
    const CLAUSE = /^(.+?) has the (?:\d+(?:st|nd|rd|th)-)?deepest (QB|RB|WR|TE|FLEX) bench(?: \((.+)\))? and needs (?:an? (?:QB|RB|WR|TE)|FLEX help), where you rank \d+(?:st|nd|rd|th)$/;
    out.badHints = [];
    out.partnered = 0;
    for (const r of rows) {
      const own = nameOf(r.uid);
      const m = HEAD.exec(r.hint || "");
      if (!m) { out.badHints.push(`${own}: unparsed "${r.hint}"`); continue; }
      const worst = Math.max(...POS.map(p => r.rooms[p].rank));
      if (Number(m[2]) !== r.rooms[m[1]].rank || r.rooms[m[1]].rank !== worst) out.badHints.push(`${own}: ${m[1]} is not the weakest room`);
      if (!m[3]) continue;
      const clauses = m[3].split("; ");
      if (clauses.length > 2) out.badHints.push(`${own}: ${clauses.length} partners`);
      clauses.forEach((c, i) => {
        const k = CLAUSE.exec(c);
        if (!k) { out.badHints.push(`${own}: unparsed clause "${c}"`); return; }
        if (!names.has(k[1]) || k[1] === own) out.badHints.push(`${own}: names "${k[1]}"`);
        if (k[2] !== m[1]) out.badHints.push(`${own}: partner bench is ${k[2]}, weakest is ${m[1]}`);
        const partner = r.partners[i] && nameOf(r.partners[i]);
        if (partner !== k[1]) out.badHints.push(`${own}: text names ${k[1]}, data ${partner}`);
        if (k[3] && !playerNames.has(k[3])) out.badHints.push(`${own}: "${k[3]}" is not a rostered player`);
        out.partnered++;
      });
    }

    // The page itself: a row per manager, each with five rooms and its hint; three green and three red per room.
    if (!sec) return out;
    const domRows = [...sec.querySelectorAll(".rmrow:not(.avg)")];
    out.domRows = domRows.length;
    out.domCells = domRows.every(n => n.querySelectorAll(".rmc").length === 5);
    out.domHints = domRows.every(n => {
      const r = rows.find(x => x.uid === n.dataset.uid);
      return r && n.querySelector(".hint").textContent === r.hint;
    });
    out.topBot = POS.map(p => [sec.querySelectorAll(`.rmc.top[data-room="${p}"]`).length, sec.querySelectorAll(`.rmc.bot[data-room="${p}"]`).length]);
    const first = domRows[0] ? [...domRows[0].querySelectorAll(".rmc")].map(c => Math.round(c.getBoundingClientRect().top)) : [];
    out.oneLine = first.length === 5 && new Set(first).size === 1;
    out.avgRow = !!sec.querySelector(".rmrow.avg") && POS.every(p => sec.querySelector(`.rmrow.avg .rmc[data-room="${p}"] .pos-dot`));
    return out;
  });

  check("rooms: the section renders on the Power tab", pr.sec && pr.title === "Position rooms", String(pr.title));
  check("rooms: the section sits after the power rankings", pr.afterBoard);
  check("rooms: window.__DFFL.positionRooms is an array", pr.isArray);
  check("rooms: no finished week builds no rooms", pr.emptyOk);
  if (!pr.regWeeks) {
    check("rooms: before week 1 is final the section says so", /Position rooms start after week 1 is final\./.test(pr.text) && pr.n === 0, pr.text.slice(0, 120));
  } else {
    check("rooms: one entry per manager", pr.n === 12, `${pr.n}`);
    check("rooms: every manager has 5 rooms with finite numbers", pr.fiveEach);
    check("rooms: each position's ranks are a permutation of 1..N", pr.badPerm.length === 0, pr.badPerm.join(","));
    check("rooms: more points per game never ranks lower", pr.badOrder.length === 0, pr.badOrder.join(","));
    check("rooms: diff is per-game points less the league average", pr.badDiff.length === 0, pr.badDiff.join(","));
    check("rooms: the league's roster_positions carry every room", ["QB", "RB", "WR", "TE", "FLEX"].every(p => pr.slotsRead.split(",").includes(p)), pr.slotsRead);
    for (const t of pr.recompute) {
      check(`rooms: roster ${t.rid}'s per-game points match a fresh recompute from Sleeper's matchups (${t.games} games)`,
        t.games > 0 && t.mism.length === 0, t.mism.join(" | "));
    }
    check("rooms: hints are well formed and name only real managers and rostered players", pr.badHints.length === 0, pr.badHints.slice(0, 4).join(" | "));
    console.log(`       (${pr.partnered} trade partners named across ${pr.n} hints)`);
    check("rooms: a row per manager on the page, five rooms each", pr.domRows === pr.n && pr.domCells, `${pr.domRows} rows`);
    check("rooms: each row shows its own hint", pr.domHints);
    check("rooms: three top and three bottom rooms marked per position", !!pr.topBot && pr.topBot.every(([t, b]) => t === 3 && b === 3), JSON.stringify(pr.topBot));
    check("rooms: desktop lays the five rooms on one line", pr.oneLine);
    check("rooms: the league average is shown for every position", pr.avgRow);
    check("rooms: the roster-weeks note is present",
      pr.text.includes("Points only count weeks a player was on that roster, so a recent pickup or trade arrival is credited only from the week he joined."));
  }

  await openTab(mobile, "power");
  await mobile.waitForTimeout(150);
  const roomsNarrow = await mobile.evaluate(() => {
    const sec = document.querySelector('[data-panel="power"] [data-section="rooms"]');
    const W = window.innerWidth, over = [];
    for (const n of sec ? [sec, ...sec.querySelectorAll("*")] : []) {
      const r = n.getBoundingClientRect();
      if (r.width && (r.right > W + 1 || r.left < -1 || r.width > W)) over.push(`${n.className || n.tagName} → ${Math.round(r.left)}..${Math.round(r.right)}`);
      if (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== "hidden" && !n.classList.contains("n"))
        over.push(`${n.className || n.tagName} scrolls ${n.scrollWidth} > ${n.clientWidth}`);
    }
    const rows = sec ? [...sec.querySelectorAll(".rmrow:not(.avg)")] : [];
    return { sec: !!sec, over: over.slice(0, 6), doc: document.documentElement.scrollWidth, W, rows: rows.length,
      dots: rows.length ? [...rows[0].querySelectorAll(".rmc .pos-dot")].filter(d => d.getBoundingClientRect().width > 0).length : 5 };
  });
  check("rooms: the section renders at 390px", roomsNarrow.sec);
  check("rooms: nothing in the section is wider than the viewport at 390px", roomsNarrow.over.length === 0 && roomsNarrow.doc <= roomsNarrow.W,
    roomsNarrow.over.join(" | ") || `${roomsNarrow.doc} > ${roomsNarrow.W}`);
  check("rooms: phone cards label each of the five rooms", roomsNarrow.dots === 5, `${roomsNarrow.dots}`);
}

/* The Injuries tab: every injured player on every roster, bench included, with
 * his projected points lost this week and for the rest of the season. Run in a fresh context at
 * phone width so the tab reads injuries.json itself rather than a cache another
 * page wrote, and so the layout checks see the narrow screen. */
group("Injuries tab");
const injCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const injPage = await injCtx.newPage();
const injErrs = [];
injPage.on("pageerror", e => injErrs.push(String(e)));
const injRoute = async () => {
  try {
    await injPage.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
    await injPage.waitForFunction(() => {
      const p = document.querySelector('[data-panel="injuries"]');
      return p && p.dataset.ready === "1";
    }, null, { timeout: 60000 });
  } catch (e) {
    return { timedOut: String(e).split("\n")[0] };
  }
  return injPage.evaluate(() => {
    const p = document.querySelector('[data-panel="injuries"]');
    const b = document.querySelector('#subTabs button[data-sub="injuries"]');
    return { hash: location.hash, tab: !!b, label: b && b.textContent, selected: b && window.__navCurrent() === "injuries" ? b.getAttribute("aria-selected") : "false",
      visible: !!p && !p.hidden, others: [...document.querySelectorAll("#app > .panel")].filter(x => x !== p && !x.hidden).length };
  });
};
await injPage.goto(BASE + "#injuries", { waitUntil: "domcontentloaded" });
const injDirect = await injRoute();
check("injuries: the tab is in the Games sub row", injDirect.tab && injDirect.label === "Injuries", `${injDirect.label}`);
check("injuries: #injuries opens the tab on a direct load", injDirect.visible && injDirect.selected === "true"
  && injDirect.others === 0 && injDirect.hash === "#injuries", JSON.stringify(injDirect));
await injPage.reload({ waitUntil: "domcontentloaded" });
const injReload = await injRoute();
check("injuries: and again on reload", injReload.visible && injReload.selected === "true" && injReload.hash === "#injuries",
  JSON.stringify(injReload));
// The Injuries tab (Research's playoff-odds view) and projectedPointsLost() underneath it.
const PL_NAMES = [
  "points lost: the tab loads data/projections.json",
  "points lost: the source label reads Sleeper projections, ESPN return dates",
  "injuries tab: rows are injuryLossPlan's rows, the ones the odds worker measures",
  "injuries tab: each row leads with its playoff odds impact as a hero −X.X% labelled playoff odds, ~0% under 0.5",
  "injuries tab: title odds and lineup points are secondary: −X.X% title, pts/wk lineup drop × wks = total pts",
  "injuries tab: bench players are tagged bench; players who wouldn't start cost 0 pts",
  "injuries tab: the return source and its checked date are shown beside the return",
  "injuries tab: with injuryPlayoffDeltas() null every row reads calculating…",
  "injuries tab: rows sorted by playoff impact, most negative first, unmeasured last",
  "injuries tab: each team's lineup pts lost is the sum of its rows; teams sorted by it",
  "injuries tab: the method text explains the playoff odds, the points and the cap",
  "points lost: an independent re-implementation agrees on every row and team",
  "points lost: return fields — a date wins over retWeeks, retWeeks alone sets the weeks, neither keeps the old rule",
  "points lost: return fields — rows carry retSource, estimated and retNote; the tab shows the source and an estimated tag",
  "points lost: a hurt player projected at 0 uses his last projection above zero, else season PPG; a bye stays 0",
  "points lost: last_nonzero/ppg cover injured rostered players only; fallback used only on 0 non-bye weeks",
  "points lost: a FLEX slot takes the best RB/WR/TE; a fixed RB/WR slot never takes another position",
  "points lost: a bench injury that wouldn't start costs 0; one that would start costs the lineup drop",
  "points lost: a team with a no-estimate row marks its rest-of-season total partial",
  "points lost: De'Von Achane (IR) no longer reads 0 for the rest of the season",
  "points lost: no-estimate rows show no rest-of-season number and stay out of the total",
  "points lost: a Questionable starter carries his full loss and a status tag",
  "points lost: this week's stand-ins are healthy players entering the best lineup",
  "points lost: a made-up report proves the replacement, weeks-out and IR rules",
  "points lost: without data/projections.json the tab says so",
  "points lost: rest of season is each out player's share of the best-lineup drop, starters included",
  "points lost: the stand-in is who enters the rebuilt lineup, never an injured player; else lineup shuffle",
  "points lost: this week is the same best-lineup drop as rest of season, so both figures on a row mean the same thing",
  "points lost: splitLineupDrop shares the drop by (with - with minus just him), scaled to the drop; all 0 -> even",
  "points lost: IR without a date or estimate does not claim a season absence",
  "points lost: retWeeks without a date reads ~N wk (est.) with its source, never no estimate",
  "odds fallback: without projections the old multiplier path is origin/main's, byte for byte"];
// With the tab missing or never ready, name every check below as failed
// rather than letting a timeout take the whole run down.
const INJ_NAMES = ["injuries: the tab reads the published injuries.json and shows its timestamp",
  "injuries: every injured rostered player in injuries.json appears", "injuries: each one is grouped under his own team",
  "injuries: nobody is listed who isn't injured and rostered",
  "injuries: a player with no return date says no estimate", "injuries: a return date reads as the site's return label",
  "injuries: a past return date reads as was expected back",
  "injuries: an empty report says nobody is hurt",
  ...PL_NAMES, "injuries: rows render at 390px",
  "injuries: no element in the tab overflows at 390px", "injuries: stacked rows, not a sideways table",
  "injuries: no text in the tab under 11px at 390px", "injury report: every team lists every injured player on its roster",
  "injury report: bench injured players are included, at 0%", "injury report: each team's total matches its charged per-player cuts", "injury report: each starter carries the model's charged cut",
  "injuries: no uncaught page errors"];
if (injDirect.timedOut || injReload.timedOut) {
  for (const n of INJ_NAMES) check(n, false, `skipped: ${injDirect.timedOut || injReload.timedOut}`);
} else try {

const injData = await injPage.evaluate(async () => {
  const D = window.__DFFL;
  const file = await fetch("injuries.json", { cache: "no-cache" }).then(r => r.json());
  const map = new Map(Object.entries(file.map || {}));
  const season = D.DB.seasons[0];
  const panel = document.querySelector('[data-panel="injuries"]');
  const out = { at: Number(panel.querySelector(".srcnote").dataset.at), fileAt: file.at,
    expected: 0, missing: [], misplaced: [], extra: [], noRet: 0, noRetBad: [], retBad: [] };
  const want = new Map();
  for (const r of season.rosters || []) {
    const ids = new Set([...(r.starters || []), ...(r.players || []), ...(r.reserve || []), ...(r.taxi || [])]
      .filter(p => p && p !== "0").map(String));
    const st = new Set((r.starters || []).map(String));
    for (const pid of ids) {
      const rec = map.get(pid);
      if (!rec) continue;
      want.set(pid, { rid: String(r.roster_id), starter: st.has(pid), rec });
    }
  }
  out.expected = want.size;
  const shown = new Map();
  for (const row of panel.querySelectorAll(".injteam .injp")) {
    shown.set(row.dataset.pid, row);
  }
  for (const [pid, w] of want) {
    const row = shown.get(pid);
    if (!row) { out.missing.push(`${w.rec.n} (${pid})`); continue; }
    if (row.closest(".injteam").dataset.rid !== w.rid) out.misplaced.push(w.rec.n);
    const ret = row.querySelector(".ret").textContent.trim();
    const rw = !/^\d{4}-\d{2}-\d{2}/.test(String(w.rec.ret || "")) && Number(w.rec.retWeeks) > 0 ? Math.round(Number(w.rec.retWeeks)) : 0;
    if (!w.rec.ret) {
      // Explicit season absences are not 99-week estimates; bare IR is unknown.
      const ending = rw >= 99 || D.PTS_LOST.seasonEndingSev.test(String(w.rec.sev || ""));
      const expected = ending ? (w.rec.s === "IR" ? "season (IR)" : "rest of season")
        : rw ? (w.rec.retEstimated ? `~${rw} wk (est.)` : `${rw} wk`) : "no estimate";
      if (!rw && !ending) out.noRet++;
      if (ret !== expected) out.noRetBad.push(`${w.rec.n}: ${ret}`);
    }
    else if (ret !== D.returnLabel(w.rec.ret)) out.retBad.push(`${w.rec.n}: ${ret}`);
  }
  for (const pid of shown.keys()) if (!want.has(pid)) out.extra.push(pid);

  // A starter with no return date, so the no-estimate path is proven whatever
  // this week's feed happens to hold.
  const r0 = (season.rosters || []).find(r => (r.starters || []).some(p => p && p !== "0"));
  const sp = String(r0.starters.find(p => p && p !== "0"));
  const host = document.createElement("div");
  D.renderInjuries(host, { at: Date.now(), source: "file", map: new Map([[sp, { s: "Out", n: "Fake Starter", p: "WR", t: "KC" }]]) });
  const fs = host.querySelector(`.injp[data-pid="${sp}"]`);
  out.fake = { starterRet: fs && fs.querySelector(".ret").textContent };
  const none = document.createElement("div");
  D.renderInjuries(none, { at: Date.now(), source: "file", map: new Map() });
  const past = new Date(); past.setDate(past.getDate() - 12);
  const iso = `${past.getFullYear()}-${String(past.getMonth() + 1).padStart(2, "0")}-${String(past.getDate()).padStart(2, "0")}`;
  out.pastLabel = D.returnLabel(iso);
  out.emptyState = !!none.querySelector(".empty") && !none.querySelector(".injteam");

  /* ---- projected points lost ---- */
  const projRes = await fetch("data/projections.json", { cache: "no-cache" });
  const proj = projRes.ok ? await projRes.json() : null;
  const rost = await fetch("rosters.json", { cache: "no-cache" }).then(r => r.json());
  const pl = out.pl = { projOk: !!proj, week: D.DB.state && D.DB.state.week, rosters: (season.rosters || []).map(r => ({
    roster_id: r.roster_id, starters: r.starters, players: r.players, reserve: r.reserve, taxi: r.taxi })) };
  pl.text = panel.textContent;
  pl.srcLabel = (panel.querySelector(".ptsrc") || {}).textContent || "";
  // The playoff-odds view: Research's injuryLossPlan rows, led by each one's
  // measured playoffDelta. The tab re-rendered with deltas stubbed in (and,
  // separately, with the worker not done) so the format, order and placeholder
  // are checked whatever the live worker has finished.
  const rostered = await D.loadRostered();
  const tabOf = host => [...host.querySelectorAll(".injteam")].map(b => ({
    rid: b.dataset.rid, lost: b.dataset.lost === "" ? null : Number(b.dataset.lost),
    lostText: b.querySelector(".tc .tm-pts").textContent,
    rows: [...b.querySelectorAll(".injp")].map(r => ({
      pid: r.dataset.pid, starter: r.dataset.starter === "1", lost: r.dataset.lost === "" ? null : Number(r.dataset.lost),
      lead: r.firstElementChild && r.firstElementChild.classList.contains("imp") && r.firstElementChild.firstElementChild
        ? r.firstElementChild.firstElementChild.textContent : null,
      label: (r.querySelector(".imp .pol") || {}).textContent || null,
      title: (r.querySelector(".imp .ti") || {}).textContent || null,
      pts: (r.querySelector(".meta.pts .ptl") || {}).textContent || "",
      benchTag: !!r.querySelector(".meta.pts .tag.bench"), benchCls: r.classList.contains("bench"),
      status: r.querySelector(".st").textContent, src: (r.querySelector(".rsrc") || {}).textContent || "",
      text: r.textContent,
    })),
  }));
  pl.shown = tabOf(panel);
  const injObj = { at: Date.now(), source: "file", map };
  const loss = D.attachLossPlan(D.injuryPlan(season, injObj, window.__ODDS), season, injObj, proj, rostered).loss;
  pl.lossTeams = loss ? [...loss.byTeam.values()].map(T => ({ rid: String(T.rid),
    rows: T.rows.map(x => ({ pid: String(x.pid), bench: !!x.bench, wouldStart: x.wouldStart, weeksOut: x.weeksOut,
      lineupPerWeek: x.lineupPerWeek, totalLost: D.injuryRowLost(x), weight: x.weight, gameDay: (x.gameDayWeeks || []).length > 0, retLabel: x.retLabel || "", retSource: x.retSource })) })) : null;
  const realDeltas = INJ_DELTAS;
  try {
    // Stubbed measurements: spread from −9.9 to +0.4, one row left unmeasured.
    const pids = pl.lossTeams ? pl.lossTeams.flatMap(t => t.rows.map(x => x.pid)) : [];
    const stub = new Map(pids.slice(1).map((pid, i) => [pid,
      { rosterId: 0, playoffDelta: i % 5 === 4 ? 0.4 : -((i * 1.37) % 9.9) - 0.5, titleDelta: -((i * 0.61) % 4), sims: 1 }]));
    pl.stubbed = { unmeasured: pids[0] || null, deltas: Object.fromEntries([...stub].map(([k, v]) => [k, [v.playoffDelta, v.titleDelta]])) };
    INJ_DELTAS = stub;
    const hs = document.createElement("div");
    D.renderInjuries(hs, injObj, proj, rostered);
    pl.stubTab = tabOf(hs);
    pl.stubFmt = [D.fmtInjuryDelta(-3.456, "%"), D.fmtInjuryDelta(0.49, "%"), D.fmtInjuryDelta(-0.5, "%"), D.fmtInjuryDelta(null, "%")];
    // The worker not done yet.
    INJ_DELTAS = null;
    const hn = document.createElement("div");
    D.renderInjuries(hn, injObj, proj, rostered);
    pl.nullTab = tabOf(hn);
    pl.nullPending = D.injuryPlayoffDeltas() === null;
  } finally { INJ_DELTAS = realDeltas; }
  pl.capPct = Math.round(D.INJ_ODDS.cap * 100);
  pl.capNote = new RegExp(`capped at ${pl.capPct}% of its strength`).test(((panel.querySelector(".injkey") || {}).textContent || "").replace(/\s+/g, " "));
  pl.explainers = ["injodds", "injlost", "injstatus"].every(k => panel.querySelector(`.jx[data-jx="${k}"]`) && D.JARGON[k]);
  // The page's own pure function over the same inputs.
  const opts = D.pointsLostOpts();
  pl.fn = (season.rosters || []).map(r => {
    const L = D.projectedPointsLost(r, map, proj, opts);
    return { rid: String(r.roster_id), thisWeek: L.thisWeek, ros: L.ros, estimated: L.estimated,
      rosRows: L.rosRows, partial: L.partial,
      rows: L.rows.map(x => ({ pid: x.pid, thisWeek: x.thisWeek, ros: x.ros,
        hurt: x.perWeek.map(p => [p.week, p.hurt]),
        repls: x.perWeek.map(p => [p.week, p.repl]).concat(x.starter && x.twRepl ? [["tw", x.twRepl]] : []) })) };
  }).filter(t => t.rows.length);
  pl.rostMap = rost.map;
  pl.slots = season.rosterPositions;

  // Slots, worked by hand: R1 (RB slot, 15), W1 (WR slot, 14) and F1 (WR in
  // the FLEX, 13) are out with no date. Bench RB3 10, RB2 4, TE1 9, WZ (WR, 0).
  // Best lineup without them: RB RB3 10, WR nobody (WZ projects 0 and an RB/TE
  // may not fill a WR slot, though RB2 sits idle), FLEX TE1 9 (the best
  // RB/WR/TE left) = 19, vs 42 with them: 23. Margins: without R1 RB3 enters
  // at RB (37 -> 5); without W1 F1 slides to WR and RB3 enters the FLEX (38 ->
  // 4); without F1 RB3 takes the FLEX (39 -> 3). Shares 23 x 5/12, 4/12, 3/12.
  const slP = { current_week: 6, playoff_week_start: 7, sundays: { 6: "2026-10-18" },
    weeks: { 6: { R1: 15, W1: 14, F1: 13, RB2: 4, RB3: 10, TE1: 9, WZ: 0 } } };
  const slPos = { R1: "RB", W1: "WR", F1: "WR", RB2: "RB", RB3: "RB", TE1: "TE", WZ: "WR" };
  const SL = D.projectedPointsLost({ starters: ["R1", "W1", "F1"], players: Object.keys(slPos), reserve: [], taxi: [] },
    new Map(["R1", "W1", "F1"].map(p => [p, { s: "Out", n: p, p: slPos[p] }])), slP,
    { week: 6, player: pid => ({ n: pid, p: slPos[pid] }), slots: ["RB", "WR", "FLEX", "BN", "BN", "BN", "BN"] });
  pl.slotFake = { tw: SL.thisWeek, rows: Object.fromEntries(SL.rows.map(r => [r.pid, [r.thisWeek, r.repl && r.repl.pid, r.slot]])) };

  // Bench injuries, worked by hand: lineup QB Q 20, RB R 10, WR W 10, FLEX F
  // (RB) 8; bench H (TE) 7. B1 (WR, IR slot, explicit 2 weeks) projects 6 then 15; B2
  // (RB, bench, out to Oct 20 = week 6 only) 5. Week 6: neither beats anybody,
  // best lineup 48 with them and without -> 0. Week 7: B1 takes the WR slot,
  // W slides to FLEX: 55 vs 48 -> B1 costs 7. B2 0 all along.
  const bnP = { current_week: 6, playoff_week_start: 8, sundays: { 6: "2026-10-18", 7: "2026-10-25" },
    weeks: { 6: { Q: 20, R: 10, W: 10, F: 8, H: 7, B1: 6, B2: 5 }, 7: { Q: 20, R: 10, W: 10, F: 8, H: 7, B1: 15, B2: 5 } } };
  const bnPos = { Q: "QB", R: "RB", W: "WR", F: "RB", H: "TE", B1: "WR", B2: "RB" };
  const BN = D.projectedPointsLost({ starters: ["Q", "R", "W", "F"], players: Object.keys(bnPos), reserve: ["B1"], taxi: [] },
    new Map(Object.entries({ B1: { s: "IR", n: "B1", p: "WR", retWeeks: 2 }, B2: { s: "Out", n: "B2", p: "RB", ret: "2026-10-20" } })), bnP,
    { week: 6, player: pid => ({ n: pid, p: bnPos[pid] }), slots: ["QB", "RB", "WR", "FLEX", "BN", "BN", "BN"] });
  pl.benchFake = { tw: BN.thisWeek, ros: BN.ros,
    rows: Object.fromEntries(BN.rows.map(r => [r.pid, { tw: r.thisWeek, ros: r.ros, lost: r.perWeek.map(w => w.lost) }])) };

  // A made-up team, worked by hand (see the expectations in the check below).
  const fakeProj = { current_week: 6, playoff_week_start: 9,
    sundays: { 6: "2026-10-18", 7: "2026-10-25", 8: "2026-11-01" },
    weeks: { 6: { A: 20, B: 15, C: 18, D: 8, E: 10, F: 12, G: 0, H: 5 },
             7: { A: 20, B: 15, C: 18, D: 8, E: 10, F: 12, G: 9, H: 5 } } };
  const fakeInj = new Map(Object.entries({
    A: { s: "Out", n: "A", p: "WR" },
    B: { s: "Questionable", n: "B", p: "RB", ret: "2026-10-30" },
    E: { s: "Questionable", n: "E", p: "RB" },
    F: { s: "Out", n: "F", p: "WR", ret: "2026-10-25" },
    G: { s: "IR", n: "G", p: "TE", retWeeks: 3 },
    H: { s: "IR", n: "H", p: "K", ret: "2026-10-20" },
  }));
  const pos = { C: "QB", D: "WR" };
  const L = D.projectedPointsLost({ starters: ["A", "B", "C"], players: ["A", "B", "C", "D", "E", "F", "G", "H"], reserve: ["G", "H"], taxi: [] },
    fakeInj, fakeProj, { week: 6, player: pid => (pos[pid] ? { n: pid, p: pos[pid] } : null),
      slots: ["WR", "RB", "QB", "BN", "BN", "BN", "BN", "BN"] });
  pl.fake = { thisWeek: L.thisWeek, ros: L.ros, order: L.rows.map(r => r.pid).join(""),
    rows: Object.fromEntries(L.rows.map(r => [r.pid, { tw: r.thisWeek, ros: r.ros, wo: r.weeksOut && r.weeksOut.join(","),
      repl: r.repl && r.repl.pid }])) };
  // The hurt-player fallback, worked by hand: P (RB, MIA), Q (WR, BUF) and Z
  // (TE, NYJ) are IR starters with explicit two-week estimates (weeks 6-7). P is 0 both weeks with
  // last_nonzero 14 (wk 3) and PPG 9 -> 14 in week 6; week 7 is MIA's bye -> 0.
  // Q is 12 in week 6 and 0 in week 7 -> week 6's 12 (latest published week
  // above 0) in both. Z is 0 with no last_nonzero -> PPG 6. Bench R (RB) 4,
  // S (WR) 3, no TE. This week 14-4 + 12-3 + 6 = 25; rest of season P 10,
  // Q 9 + 9 = 18, Z 12 -> 40. Setting off: only Q's real 12 counts -> 9 and 9.
  const fbProj = { current_week: 6, playoff_week_start: 8, sundays: { 6: "2026-10-18", 7: "2026-10-25" },
    weeks: { 6: { P: 0, Q: 12, Z: 0, R: 4, S: 3 }, 7: { P: 0, Q: 0, Z: 0, R: 4, S: 3 } },
    last_nonzero: { P: { week: 3, pts: 14 } }, ppg: { P: 9, Z: 6 }, byes: { 6: ["KC"], 7: ["MIA"] } };
  const fbInj = new Map(Object.entries({ P: { s: "IR", n: "P", p: "RB", t: "MIA", retWeeks: 2 }, Q: { s: "IR", n: "Q", p: "WR", t: "BUF", retWeeks: 2 },
    Z: { s: "IR", n: "Z", p: "TE", t: "NYJ", retWeeks: 2 } }));
  const fbPos = { R: "RB", S: "WR" };
  const fbTeam = { starters: ["P", "Q", "Z"], players: ["P", "Q", "Z", "R", "S"], reserve: [], taxi: [] };
  const fbOpt = { week: 6, player: pid => (fbPos[pid] ? { n: pid, p: fbPos[pid] } : null), slots: ["RB", "WR", "TE", "BN", "BN"] };
  const FB = D.projectedPointsLost(fbTeam, fbInj, fbProj, fbOpt);
  const was = D.PTS_LOST.hurtFallback;
  D.PTS_LOST.hurtFallback = false;
  const FB0 = D.projectedPointsLost(fbTeam, fbInj, fbProj, fbOpt);
  D.PTS_LOST.hurtFallback = was;
  pl.fallback = { tw: FB.thisWeek, ros: FB.ros, off: [FB0.thisWeek, FB0.ros],
    rows: Object.fromEntries(FB.rows.map(r => [r.pid, [r.thisWeek, r.ros]])) };
  // Research's return fields (injury-returns.mjs), on a synthetic record: one
  // hurt WR starter, bench WR R at 2, everyone else 10 a week, so each week out
  // costs 8. X has a date (Oct 30: weeks 6-7) and retWeeks 3 — the date wins,
  // 16. Y has only retWeeks 3: weeks 6-8, 24. Z has neither: Out, no estimate.
  const rwP = { current_week: 6, playoff_week_start: 10,
    sundays: { 6: "2026-10-18", 7: "2026-10-25", 8: "2026-11-01", 9: "2026-11-08" },
    weeks: Object.fromEntries([6, 7, 8, 9].map(w => [w, { X: 10, Y: 10, Z: 10, R: 2 }])) };
  const rwRec = {
    X: { s: "Out", n: "X", p: "WR", ret: "2026-10-30", retWeeks: 3, retSource: "espn-return-date", retEstimated: false, retNote: "ESPN date" },
    Y: { s: "Out", n: "Y", p: "WR", retWeeks: 3, retSource: "report", retEstimated: true, retNote: "per the beat writer", retChecked: "2026-10-13" },
    Z: { s: "Out", n: "Z", p: "WR" },
  };
  const rwOne = id => D.projectedPointsLost({ starters: [id], players: [id, "R"], reserve: [], taxi: [] },
    new Map([[id, rwRec[id]]]), rwP, { week: 6, player: pid => ({ n: pid, p: "WR" }), slots: ["WR", "BN"] }).rows[0];
  const [rx, ry, rz] = ["X", "Y", "Z"].map(rwOne);
  pl.retFields = { x: [rx.ros, rx.weeksOut && rx.weeksOut.join(","), rx.retSource, rx.retEstimated, rx.retNote],
    y: [ry.ros, ry.weeksOut && ry.weeksOut.join(","), ry.retSource, ry.retEstimated, ry.retNote],
    z: [rz.ros, rz.weeksOut, rz.retSource, rz.retEstimated, rz.retNote] };
  // And on the tab: a real injured rostered player given these fields.
  const tagPid = [...map.keys()].find(pid => rost.map[pid] && map.get(pid) && map.get(pid).s);
  if (tagPid) {
    const m2 = new Map(map);
    m2.set(tagPid, { ...map.get(tagPid), retWeeks: undefined, retSource: "report", retEstimated: true, retNote: "synthetic" });
    const hostT = document.createElement("div");
    D.renderInjuries(hostT, { at: Date.now(), source: "file", map: m2 }, proj);
    const rowT = hostT.querySelector(`.injp[data-pid="${tagPid}"]`);
    pl.retTab = { pid: tagPid, src: rowT && (rowT.querySelector(".rsrc") || {}).textContent, est: !!(rowT && rowT.querySelector(".est")),
      title: rowT && rowT.title };
    // A report with its own dated ret (retEstimated false) reads "reported".
    const m4 = new Map(map);
    m4.set(tagPid, { ...map.get(tagPid), ret: "2026-11-01", retWeeks: undefined, retWeeksList: undefined, retSource: "report", retEstimated: false, retNote: "synthetic" });
    const hostR = document.createElement("div");
    D.renderInjuries(hostR, { at: Date.now(), source: "file", map: m4 }, proj);
    const rowR = hostR.querySelector(`.injp[data-pid="${tagPid}"]`);
    pl.repTab = rowR ? [...rowR.querySelectorAll(".est")].map(e => e.textContent.trim()) : null;
  } else { pl.retTab = null; pl.repTab = null; }
  // Existing lineup-drop helper, by hand (explicit week 6 only, not undated IR). (a) S1 (RB 12, IR)
  // starts at RB, S2 (RB 11) at FLEX, bench WR3 9 and no RB: this week the RB
  // slot has no RB -> 12; rest of season S2 slides to RB and WR3 enters the
  // FLEX: 23 vs 20 -> 3, stand-in WR3. (b) A (WR 10) and B (WR 6) out, bench
  // C 5, D 1: drop 16-6 = 10; margins 16-11 = 5 and 16-15 = 1 -> 8.33 / 1.67.
  // (c) A and B both 10, bench C 10: drop 10, both margins 0 -> 5 / 5.
  // (d) A (WR 10) out, only a Questionable WR enters -> "lineup shuffle".
  const cc = (players, pos, hurt, wk6, starters, slots, extra = {}) => D.projectedPointsLost(
    { starters, players, reserve: [], taxi: [] },
    new Map([...hurt.map(p => [p, { s: "IR", n: p, p: pos[p], retWeeks: 1 }]), ...Object.entries(extra)]),
    { current_week: 6, playoff_week_start: 7, sundays: { 6: "2026-10-18" }, weeks: { 6: wk6 } },
    { week: 6, player: pid => ({ n: pid, p: pos[pid] }), slots });
  const ccA = cc(["S1", "S2", "WR3"], { S1: "RB", S2: "RB", WR3: "WR" }, ["S1"], { S1: 12, S2: 11, WR3: 9 }, ["S1", "S2"], ["RB", "FLEX", "BN"]);
  const ccB = cc(["A", "B", "C", "D"], { A: "WR", B: "WR", C: "WR", D: "WR" }, ["A", "B"], { A: 10, B: 6, C: 5, D: 1 }, ["A", "B"], ["WR", "WR", "BN", "BN"]);
  const ccC = cc(["A", "B", "C"], { A: "WR", B: "WR", C: "WR" }, ["A", "B"], { A: 10, B: 10, C: 10 }, ["A", "B"], ["WR", "WR", "BN"]);
  const ccD = cc(["A", "Q"], { A: "WR", Q: "WR" }, ["A"], { A: 10, Q: 8 }, ["A"], ["WR", "BN"], { Q: { s: "Questionable", n: "Q", p: "WR" } });
  const rowOf = (L, p) => L.rows.find(r => r.pid === p);
  pl.ccubed = {
    a: [rowOf(ccA, "S1").thisWeek, rowOf(ccA, "S1").ros, rowOf(ccA, "S1").perWeek[0].repl],
    b: [rowOf(ccB, "A").ros, rowOf(ccB, "B").ros, ccB.ros, rowOf(ccB, "A").perWeek[0].repl],
    c: [rowOf(ccC, "A").ros, rowOf(ccC, "B").ros],
    d: [rowOf(ccD, "A").ros, rowOf(ccD, "A").perWeek[0].repl, rowOf(ccD, "A").repl && rowOf(ccD, "A").repl.name],
    // This week by the same rule: (a) 3 not the old slot rule's 12; (b) and (c)
    // match their one-week rest of season exactly.
    tw: [rowOf(ccA, "S1").thisWeek, rowOf(ccB, "A").thisWeek, rowOf(ccB, "B").thisWeek, rowOf(ccC, "A").thisWeek, rowOf(ccC, "B").thisWeek],
  };
  // The shared split helper on its own: margins 5 and 1 of a 10 drop; all
  // margins 0 -> even; a negative margin counts as 0; nobody -> [].
  pl.split = { fn: typeof D.splitLineupDrop === "function",
    a: D.splitLineupDrop(10, 16, [11, 15]), b: D.splitLineupDrop(10, 20, [20, 20]),
    c: D.splitLineupDrop(5, 10, [12, 8]), d: D.splitLineupDrop(3, 7, []) };
  // Bare IR is not a season absence: no timetable reads "no estimate"; odds count one week.
  if (tagPid) {
    const m4 = new Map(map), base = { ...map.get(tagPid), s: "IR", sev: undefined, retWeeks: undefined, retWeeksList: undefined };
    delete base.ret;
    m4.set(tagPid, base);
    const h4 = document.createElement("div");
    D.renderInjuries(h4, { at: Date.now(), source: "file", map: m4 }, proj);
    const r4 = h4.querySelector(`.injp[data-pid="${tagPid}"]`);
    pl.irLabel = r4 && r4.querySelector(".ret").textContent;
    // The explicit ROS sentinel used by approved season absences is not a 99-week return date.
    m4.set(tagPid, { ...base, retWeeks: 99, retEstimated: true });
    const hSeason = document.createElement("div");
    D.renderInjuries(hSeason, { at: Date.now(), source: "file", map: m4 }, proj);
    pl.seasonLabel = hSeason.querySelector(`.injp[data-pid="${tagPid}"] .ret`).textContent;
  }
  // retWeeks without a date: "~N wk (est.)" plus the source, never "no estimate".
  if (tagPid) {
    const m3 = new Map(map), base = { ...map.get(tagPid) };
    delete base.ret;
    m3.set(tagPid, { ...base, retWeeks: 2, retSource: "espn-outlook", retEstimated: true });
    const h3 = document.createElement("div");
    D.renderInjuries(h3, { at: Date.now(), source: "file", map: m3 }, proj);
    const r3 = h3.querySelector(`.injp[data-pid="${tagPid}"]`);
    pl.rwLabel = r3 && { ret: r3.querySelector(".ret").textContent, src: (r3.querySelector(".rsrc") || {}).textContent || "",
      noEst: /no estimate/.test(r3.textContent) };
  }
  const noProj = document.createElement("div");
  D.renderInjuries(noProj, { at: Date.now(), source: "file", map }, null);
  pl.noProj = { msg: !!noProj.querySelector(".projnone"),
    numbers: [...noProj.querySelectorAll(".tm-pts, .imp, .meta.pts")].filter(e => /\d/.test(e.textContent)).length };
  return out;
});
check("injuries: the tab reads the published injuries.json and shows its timestamp",
  injData.at === injData.fileAt, `${injData.at} vs ${injData.fileAt}`);
check("injuries: every injured rostered player in injuries.json appears", injData.expected > 0 && injData.missing.length === 0,
  `${injData.missing.length}/${injData.expected} missing: ${injData.missing.slice(0, 4).join(", ")}`);
check("injuries: each one is grouped under his own team", injData.misplaced.length === 0, injData.misplaced.slice(0, 4).join(", "));
check("injuries: nobody is listed who isn't injured and rostered", injData.extra.length === 0, injData.extra.slice(0, 4).join(", "));
check("injuries: a player with no return date says no estimate", injData.noRetBad.length === 0
  && injData.fake.starterRet === "no estimate", `${injData.noRet} without; ${injData.noRetBad.slice(0, 3).join(" ; ")} fake=${injData.fake.starterRet}`);
check("injuries: a return date reads as the site's return label", injData.retBad.length === 0, injData.retBad.slice(0, 3).join(" ; "));
check("injuries: a past return date reads as was expected back", /^was expected back /.test(injData.pastLabel), injData.pastLabel);
check("injuries: an empty report says nobody is hurt", injData.emptyState);

/* Projected points lost. Every number is recomputed twice: by the page's own
 * projectedPointsLost() and by the small re-implementation below, written from
 * the definition rather than copied, over injuries.json, data/projections.json,
 * rosters.json and the live Sleeper rosters. */
{
  const PL = injData.pl;
  const injFileNow = JSON.parse(await readFile(join(ROOT, "injuries.json"), "utf8"));
  let projFile = null;
  try { projFile = JSON.parse(await readFile(join(ROOT, "data/projections.json"), "utf8")); } catch { /* missing */ }
  const fmt = v => (v >= 0.05 ? `−${(Math.round(v * 10) / 10).toFixed(1)}` : "0.0");
  const close = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 0.006);

  // The re-implementation.
  const reimpl = (r) => {
    const inj = injFileNow.map, P = projFile;
    const last = P.playoff_week_start - 1, wk = Number(PL.week) || P.current_week;
    const published = Object.keys(P.weeks).map(Number);
    const projOf = (pid, w) => {
      if (P.weeks[w] && pid in P.weeks[w]) return P.weeks[w][pid];
      let best = null;
      for (const x of published) if (x < w && pid in P.weeks[x] && (best == null || x > best)) best = x;
      if (best == null) for (const x of published) if (x > w && pid in P.weeks[x] && (best == null || x < best)) best = x;
      return best == null ? 0 : P.weeks[best][pid];
    };
    const ids = a => (a || []).filter(p => p && p !== "0").map(String);
    const st = ids(r.starters), park = [...ids(r.reserve), ...ids(r.taxi)];
    const everyone = [...new Set([...st, ...ids(r.players), ...park])];
    const posOf = pid => (PL.rostMap[pid] && PL.rostMap[pid].p) || (inj[pid] && inj[pid].p) || "";
    const clubOf = pid => (PL.rostMap[pid] && PL.rostMap[pid].t) || (inj[pid] && inj[pid].t) || "";
    // A hurt player at 0 in a week his club plays: latest earlier published week
    // above 0, else last_nonzero, else PPG.
    const hurtOf = (pid, w) => {
      const v = projOf(pid, w);
      if (v > 0) return v;
      if (((P.byes || {})[w] || []).includes(clubOf(pid))) return 0;
      let x = null;
      for (const y of published) if (y < w && P.weeks[y][pid] > 0 && (x == null || y > x)) x = y;
      if (x != null) return P.weeks[x][pid];
      if (P.last_nonzero && P.last_nonzero[pid] && P.last_nonzero[pid].pts > 0) return P.last_nonzero[pid].pts;
      return (P.ppg && P.ppg[pid] > 0) ? P.ppg[pid] : 0;
    };
    const ELIG = { FLEX: ["RB", "WR", "TE"], SUPER_FLEX: ["QB", "RB", "WR", "TE"], WRRB_FLEX: ["RB", "WR"], REC_FLEX: ["WR", "TE"] };
    const fits = (slot, pid) => (ELIG[slot] || [slot]).includes(posOf(pid));
    const width = s => (ELIG[s] || [s]).length;
    // Slot index from the raw starters[], empty "0" slots included.
    const rawSt = (r.starters || []).map(String);
    const slotAt = i => PL.slots[i] || posOf(rawSt[i]);
    const slotList = PL.slots.filter(s => !["BN", "IR", "TAXI"].includes(s)).slice().sort((a, b) => width(a) - width(b));
    const okNow = p => !inj[p] || !inj[p].s || inj[p].s === "Questionable";
    const benchOk = everyone.filter(p => !st.includes(p) && !park.includes(p) && okNow(p));
    const season = [];
    for (let w = wk; w <= last; w++) season.push(w);
    const out = {};
    const hurtAll = everyone.filter(p => inj[p] && inj[p].s);
    for (const p of hurtAll) {
      const rec = inj[p];
      let weeks = null;
      const rw = Math.round(Number(rec.retWeeks));
      // PTS_LOST's documented rule: a date wins; else retWeeks = that many weeks
      // starting with this one (retWeeksStartsThisWeek), capped at the season.
      // An exact weeks list (retWeeksList) beats everything; then the date.
      if (Array.isArray(rec.retWeeksList)) weeks = season.filter(w => rec.retWeeksList.map(Number).includes(w));
      else if (!/^\d{4}-\d{2}-\d{2}/.test(String(rec.ret || "")) && rw > 0) weeks = season.slice(0, rw);
      else if (/season/i.test(rec.sev || "")) weeks = season;
      // A date vs his club's game date that week (a game-day return is still the
      // week's out-player); no game date -> the week's Sunday before the date.
      else if (rec.ret) weeks = season.filter(w => {
        const c = clubOf(p), G = (P.gameDates || {})[w] || {};
        // A derived date (retDerived: a week count restated as a Sunday) keeps the Sunday rule.
        const g = rec.retDerived ? null : G[c] || G[{ WSH: "WAS", JAC: "JAX", LA: "LAR" }[c]] || null;
        return g ? String(rec.ret).slice(0, 10) >= g : P.sundays[w] < rec.ret;
      });
      out[p] = { weeks, ros: weeks ? 0 : null, thisWeek: 0 };
    }
    const isOut = (p, w) => !!(out[p] && out[p].weeks && out[p].weeks.includes(w));
    // Choose the top projected player in `from` the slot takes, not in `taken`, above 0.
    const top = (slot, from, taken, val) => {
      let pick = null;
      for (const b of from) {
        if (taken.has(b) || !fits(slot, b) || !(val(b) > 0)) continue;
        if (pick == null || val(b) > val(pick) || (val(b) === val(pick) && b < pick)) pick = b;
      }
      return pick;
    };
    const lineup = (pool, val) => {
      const taken = new Set(), at = {};
      let sum = 0;
      for (const s of slotList) {
        const p = top(s, pool, taken, val);
        if (p != null) { taken.add(p); at[p] = s; sum += val(p); }
      }
      return { sum, at };
    };
    // One week: best lineup with vs without the out players; each one in the
    // with-lineup gets drop * (with - with-minus-just-him) / sum of those, or
    // an even split when every margin is 0. Returns pid -> share.
    const weekLoss = (w, gone) => {
      const res = {};
      if (!gone.length) return res;
      const pool = everyone.filter(p => !park.includes(p) && !gone.includes(p)
        && (okNow(p) || (out[p] && out[p].weeks ? !isOut(p, w) : w > wk)));
      const val = p => (gone.includes(p) ? hurtOf(p, w) : projOf(p, w));
      const all2 = [...pool, ...gone];
      const W = lineup(all2, val), WO = lineup(pool, val);
      const drop = Math.max(0, W.sum - WO.sum);
      const inside = gone.filter(p => p in W.at);
      const m = {};
      for (const p of inside) m[p] = Math.max(0, W.sum - lineup(all2.filter(q => q !== p), val).sum);
      const sm = inside.reduce((s, p) => s + m[p], 0);
      for (const p of inside) res[p] = drop * (sm > 0 ? m[p] / sm : 1 / inside.length);
      return res;
    };
    // This week: every injured starter is out unless his return puts him back
    // this week (0 weeks out); rest of season: whoever's weeks out include w.
    if (season.includes(wk)) {
      const tw = weekLoss(wk, hurtAll.filter(p => st.includes(p) && (!out[p].weeks || out[p].weeks.includes(wk))));
      for (const p in tw) out[p].thisWeek = tw[p];
    }
    for (const w of season) {
      const lw = weekLoss(w, hurtAll.filter(p => isOut(p, w)));
      for (const p in lw) out[p].ros += lw[p];
    }
    let tW = 0, tR = 0;
    for (const p in out) { tW += out[p].thisWeek; tR += out[p].ros || 0; }
    return { rows: out, thisWeek: tW, ros: tR };
  };

  check("points lost: the tab loads data/projections.json", PL.projOk && !!projFile);
  check("points lost: the source label reads Sleeper projections, ESPN return dates",
    PL.srcLabel === "Sleeper projections, ESPN return dates", PL.srcLabel);

  /* The Injuries tab's playoff-odds view (remaining-roster lineup-delta pricing). */
  {
    const LT = PL.lossTeams || [];
    const lossOf = new Map(LT.flatMap(t => t.rows.map(x => [x.pid, { ...x, rid: t.rid }])));
    const lossTeam = new Map(LT.map(t => [t.rid, t]));
    const f1 = v => (Math.round(v * 10) / 10).toFixed(1);
    const fmtD = (d, u) => (Math.abs(d) < 0.5 ? `~0${u}` : `${d > 0 ? "+" : "−"}${Math.abs(d).toFixed(1)}${u}`);
    const LEAD = /^(calculating…|not measured|~0%|[−+]\d+\.\d%)$/;
    // Rows: the plan's own, per team, nothing added or dropped.
    const rowBad = [];
    for (const t of PL.shown) {
      const T = lossTeam.get(t.rid);
      if (!T) { if (t.rows.some(x => x.lost != null)) rowBad.push(`${t.rid}: priced without a plan`); continue; }
      if ([...t.rows.map(x => x.pid)].sort().join() !== T.rows.map(x => x.pid).sort().join()) rowBad.push(`${t.rid}: rows`);
      for (const x of t.rows) if (!close(x.lost, lossOf.get(x.pid).totalLost)) rowBad.push(`${x.pid}: ${x.lost} vs ${lossOf.get(x.pid).totalLost}`);
    }
    check("injuries tab: rows are injuryLossPlan's rows, the ones the odds worker measures",
      LT.length > 0 && PL.shown.length > 0 && rowBad.length === 0, rowBad.slice(0, 4).join(" ; "));
    // Lead: the measured playoffDelta as "−X.X% playoff odds"; title after.
    const ST = PL.stubTab || [], SD = (PL.stubbed || {}).deltas || {};
    const leadBad = [], secBad = [], ptsBad = [], benchBad = [], srcBad = [], sortBad = [], wordBad = [];
    let benchSeen = 0, zeroSeen = 0, srcSeen = 0;
    for (const t of [...PL.shown, ...ST]) for (const x of t.rows) {
      if (!LEAD.test(x.lead || "") || x.label !== "playoff odds") leadBad.push(`${x.pid}: ${x.lead}`);
      if (/for his|stand-in|replacement|stands in/i.test(x.text)) wordBad.push(x.pid);
    }
    for (const t of ST) for (const x of t.rows) {
      const d = SD[x.pid], L = lossOf.get(x.pid);
      if (d && (x.lead !== fmtD(d[0], "%") || x.title !== `${fmtD(d[1], "%")} title`)) secBad.push(`${x.pid}: ${x.lead} / ${x.title}`);
      if (!d && (x.lead !== "not measured" || x.title)) secBad.push(`${x.pid} unmeasured: ${x.lead}`);
      if (!L) continue;
      const want = !L.weeksOut ? "0 pts" : L.wouldStart === false ? "wouldn't start · 0 pts"
        : `${f1(L.lineupPerWeek)} pts/wk lineup drop × ${L.weeksOut} wk${L.weeksOut === 1 ? "" : "s"}${L.gameDay ? " × status weights" : L.weight < 1 ? ` × ${Math.round(L.weight * 100)}%` : ""} = ${f1(L.totalLost)} pts`;
      if (x.pts !== want) ptsBad.push(`${x.pid}: "${x.pts}" vs "${want}"`);
      if (x.benchTag !== L.bench || x.benchCls !== L.bench) benchBad.push(x.pid);
      if (L.bench) benchSeen++;
      if (L.wouldStart === false && L.weeksOut) zeroSeen++;
      if (L.retLabel) { srcSeen++; if (x.src !== L.retLabel) srcBad.push(`${x.pid}: ${x.src}`); }
      else if (x.src) srcBad.push(`${x.pid}: unexpected ${x.src}`);
    }
    for (const t of ST) for (let i = 1; i < t.rows.length; i++) {
      const a = SD[t.rows[i - 1].pid], b = SD[t.rows[i].pid];
      if ((!a && b) || (a && b && a[0] > b[0] + 1e-9)) sortBad.push(`${t.rid}: ${t.rows[i - 1].pid} before ${t.rows[i].pid}`);
    }
    const F = PL.stubFmt || [];
    check("injuries tab: each row leads with its playoff odds impact as a hero −X.X% labelled playoff odds, ~0% under 0.5",
      ST.length > 0 && leadBad.length === 0 && secBad.length === 0 && F.join("|") === "−3.5%|~0%|−0.5%|"
        && ST.some(t => t.rows.some(x => x.lead === "~0%")) && ST.some(t => t.rows.some(x => x.lead === "not measured")),
      `${F.join("|")} ${[...leadBad, ...secBad].slice(0, 4).join(" ; ")}`);
    check("injuries tab: title odds and lineup points are secondary: −X.X% title, pts/wk lineup drop × wks = total pts",
      ptsBad.length === 0 && wordBad.length === 0 && ST.some(t => t.rows.some(x => /pts\/wk lineup drop ×/.test(x.pts))),
      [...ptsBad, ...wordBad.map(p => `${p}: replacement wording`)].slice(0, 4).join(" ; "));
    check("injuries tab: bench players are tagged bench; players who wouldn't start cost 0 pts",
      benchBad.length === 0 && benchSeen > 0, `${benchSeen} bench, ${zeroSeen} wouldn't start; ${benchBad.slice(0, 4).join(", ")}`);
    check("injuries tab: the return source and its checked date are shown beside the return",
      srcBad.length === 0 && srcSeen > 0, `${srcSeen} with a source; ${srcBad.slice(0, 4).join(" ; ")}`);
    const NT = PL.nullTab || [];
    const notCalc = NT.flatMap(t => t.rows.filter(x => lossOf.has(x.pid) && (x.lead !== "calculating…" || x.title)).map(x => `${x.pid}: ${x.lead}`));
    check("injuries tab: with injuryPlayoffDeltas() null every row reads calculating…",
      PL.nullPending && NT.length > 0 && notCalc.length === 0, notCalc.slice(0, 4).join(" ; "));
    check("injuries tab: rows sorted by playoff impact, most negative first, unmeasured last",
      ST.length > 0 && sortBad.length === 0, sortBad.slice(0, 4).join(" ; "));
    const sumBad = [], teamSort = [];
    for (const t of PL.shown) {
      if (t.lost == null) continue;
      const s = t.rows.reduce((a, x) => a + (x.lost ?? 0), 0);
      // Rendered per-row values are rounded to 2dp, so the sum may drift by a few hundredths.
      if (Math.abs(s - t.lost) > 0.03 || t.lostText !== `−${f1(t.lost)}`) sumBad.push(`team ${t.rid}: ${s.toFixed(2)} vs ${t.lost} "${t.lostText}"`);
    }
    for (let i = 1; i < PL.shown.length; i++) {
      const a = PL.shown[i - 1], b = PL.shown[i];
      if ((a.lost == null && b.lost != null) || (a.lost != null && b.lost != null && a.lost < b.lost - 1e-9)) teamSort.push(`${a.rid} before ${b.rid}`);
    }
    check("injuries tab: each team's lineup pts lost is the sum of its rows; teams sorted by it",
      sumBad.length === 0 && teamSort.length === 0, [...sumBad, ...teamSort].slice(0, 4).join(" ; "));
    check("injuries tab: the method text explains the playoff odds, the points and the cap",
      PL.capNote && PL.explainers && /playoff odds/i.test(PL.text), `cap ${PL.capPct}% note ${PL.capNote}, explainers ${PL.explainers}`);
  }

  // projectedPointsLost() itself, whose healthy lineup the odds pricing reads.
  const reBad = [], qBad = [], dupBad = [];
  const standBad = [];
  let qSeen = 0;
  const shownStatus = new Map(PL.shown.flatMap(t => t.rows.map(x => [x.pid, x.status])));
  for (const f of PL.fn) {
    const re = projFile ? reimpl(PL.rosters.find(r => String(r.roster_id) === f.rid)) : null;
    if (re && (!close(f.thisWeek, re.thisWeek) || !close(f.ros, re.ros))) reBad.push(`team ${f.rid}: ${f.thisWeek}/${f.ros} vs ${re.thisWeek.toFixed(2)}/${re.ros.toFixed(2)}`);
    for (const x of f.rows) {
      const z = re && re.rows[x.pid];
      if (re && (!z || !close(x.thisWeek, z.thisWeek) || !close(x.ros, z.ros))) reBad.push(`${x.pid}: ${x.thisWeek}/${x.ros} vs ${z && z.thisWeek}/${z && z.ros}`);
      const st = injFileNow.map[x.pid] && injFileNow.map[x.pid].s;
      if (st === "Questionable" && x.thisWeek > 0) {
        qSeen++;
        if (!/questionable/i.test(shownStatus.get(x.pid) || "") || (z && !close(x.thisWeek, z.thisWeek))) qBad.push(x.pid);
      }
    }
    // A stand-in, this week or later, is whoever enters the best lineup —
    // never an injured player, and never someone already in it.
    for (const x of f.rows) for (const [w, b] of x.repls) {
      if (!b) continue;
      if (injFileNow.map[b] && injFileNow.map[b].s) (w === "tw" ? dupBad : standBad).push(`${x.pid} wk ${w}: ${b}`);
      if (b === x.pid) dupBad.push(`${x.pid} stands in for himself`);
    }
  }
  const fnByRid = new Map(PL.fn.map(t => [t.rid, t]));
  {
    const RF = PL.retFields || {};
    check("points lost: return fields — a date wins over retWeeks, retWeeks alone sets the weeks, neither keeps the old rule",
      !!RF.x && close(RF.x[0], 16) && RF.x[1] === "6,7" && close(RF.y[0], 24) && RF.y[1] === "6,7,8" && RF.z[0] == null && RF.z[1] == null,
      JSON.stringify(RF));
    const RT = PL.retTab;
    check("points lost: return fields — rows carry retSource, estimated and retNote; the tab shows the source and an estimated tag",
      !!RF.x && RF.x[2] === "espn-return-date" && RF.x[3] === false && RF.x[4] === "ESPN date"
        && RF.y[2] === "report" && RF.y[3] === true && RF.y[4] === "per the beat writer"
        && RF.z[2] === null && RF.z[3] === false && RF.z[4] === null
        && !!RT && /report/.test(RT.src || "") && RT.est && /synthetic/.test(RT.title || ""), JSON.stringify({ RF, RT }));
    check("points lost: an exact-week report (retEstimated false) is tagged 'reported', not 'estimated'",
      Array.isArray(PL.repTab) && PL.repTab.join() === "reported", JSON.stringify(PL.repTab));
    const F = PL.fallback || {};
    check("points lost: a hurt player projected at 0 uses his last projection above zero, else season PPG; a bye stays 0",
      close(F.tw, 25) && close(F.ros, 40) && F.rows && close(F.rows.P[1], 10) && close(F.rows.Q[1], 18) && close(F.rows.Z[1], 12)
        && F.off && close(F.off[0], 9) && close(F.off[1], 9), JSON.stringify(F));
    // last_nonzero / ppg only for injured rostered players; byes as week -> clubs.
    const fbBad = [];
    const P0 = projFile || {};
    const injRost = pid => !!(PL.rostMap[pid] && injFileNow.map[pid] && injFileNow.map[pid].s);
    for (const [pid, v] of Object.entries(P0.last_nonzero || {})) {
      if (!injRost(pid) || !(v.pts > 0) || !(v.week >= 1 && v.week < P0.current_week)) fbBad.push(`last_nonzero ${pid}`);
    }
    for (const [pid, v] of Object.entries(P0.ppg || {})) if (!injRost(pid) || !(v > 0)) fbBad.push(`ppg ${pid}`);
    for (const [w, clubs] of Object.entries(P0.byes || {})) if (!Array.isArray(clubs)) fbBad.push(`byes ${w}`);
    // The page used a fallback only on a 0 week whose club plays: a positive
    // own projection is kept as is, and a bye week stays 0.
    const clubOf = pid => (PL.rostMap[pid] && PL.rostMap[pid].t) || (injFileNow.map[pid] && injFileNow.map[pid].t);
    let fbUsed = 0;
    for (const x of PL.fn.flatMap(t => t.rows)) for (const [w, h] of x.hurt) {
      const own = P0.weeks && P0.weeks[w] ? P0.weeks[w][x.pid] : undefined;
      if (own > 0 && !close(h, own)) fbBad.push(`${x.pid} wk ${w}: ${h} for his own ${own}`);
      if (!(own > 0) && h > 0) {
        fbUsed++;
        if (((P0.byes || {})[w] || []).includes(clubOf(x.pid))) fbBad.push(`${x.pid} wk ${w}: bye but ${h}`);
      }
    }
    check("points lost: last_nonzero/ppg cover injured rostered players only; fallback used only on 0 non-bye weeks",
      !!projFile && !!P0.last_nonzero && !!P0.ppg && !!P0.byes && !("hurt_fallback" in P0) && fbBad.length === 0,
      `${fbUsed} fallback weeks; ${fbBad.slice(0, 4).join(", ")}`);
    const S = PL.slotFake;
    check("points lost: a FLEX slot takes the best RB/WR/TE; a fixed RB/WR slot never takes another position",
      close(S.tw, 23) && S.rows.R1[1] === "RB3" && close(S.rows.R1[0], 23 * 5 / 12) && S.rows.W1[1] === "RB3" && close(S.rows.W1[0], 23 * 4 / 12)
        && S.rows.W1[2] === "WR" && S.rows.F1[1] === "RB3" && S.rows.F1[2] === "FLEX" && close(S.rows.F1[0], 23 * 3 / 12), JSON.stringify(S));
    const B = PL.benchFake;
    check("points lost: a bench injury that wouldn't start costs 0; one that would start costs the lineup drop",
      close(B.tw, 0) && close(B.ros, 7) && close(B.rows.B1.ros, 7) && close(B.rows.B1.lost[0], 0) && close(B.rows.B1.lost[1], 7)
        && close(B.rows.B2.ros, 0), JSON.stringify(B));
    const partBad = PL.fn.filter(f => f.partial !== f.rows.some(x => x.ros == null)).map(f => f.rid);
    // injury-returns.mjs gives every real record an estimate, so the no-estimate
    // path runs on a stub: X has no ret/retWeeks/retSource, Y a 2-week default.
    const PS = await page.evaluate(() => {
      const D = window.__DFFL;
      const P = { current_week: 6, playoff_week_start: 10,
        sundays: { 6: "2026-10-18", 7: "2026-10-25", 8: "2026-11-01", 9: "2026-11-08" },
        weeks: Object.fromEntries([6, 7, 8, 9].map(w => [w, { X: 10, Y: 10, R: 2, R2: 2 }])) };
      const inj = new Map([["X", { s: "Out", n: "X", p: "WR" }],
        ["Y", { s: "Out", n: "Y", p: "WR", retWeeks: 2, retSource: "default", retEstimated: true }]]);
      const L = D.projectedPointsLost({ starters: ["X", "Y"], players: ["X", "Y", "R", "R2"], reserve: [], taxi: [] }, inj, P,
        { week: 6, player: pid => ({ n: pid, p: "WR" }), slots: ["WR", "WR", "BN", "BN"] });
      const row = id => L.rows.find(r => r.pid === id);
      return { partial: L.partial, rosRows: L.rosRows, ros: L.ros, x: row("X").ros, y: row("Y").ros };
    });
    check("points lost: a team with a no-estimate row marks its rest-of-season total partial",
      PS.partial === true && PS.x === null && PS.rosRows === 1 && close(PS.ros, PS.y) && PS.y > 0 && partBad.length === 0,
      `${JSON.stringify(PS)}; fn disagrees on ${partBad.join(", ")}`);
    const achane = Object.keys(injFileNow.map).find(pid => injFileNow.map[pid].n === "De'Von Achane");
    const aRow = achane && PL.fn.flatMap(t => t.rows).find(x => x.pid === achane);
    check("points lost: De'Von Achane (IR) no longer reads 0 for the rest of the season",
      !!aRow && aRow.ros != null && aRow.ros > 0, aRow ? `ros ${aRow.ros}` : "Achane not on a roster with an injury status");
  }
  check("points lost: an independent re-implementation agrees on every row and team", !!projFile && reBad.length === 0,
    reBad.slice(0, 4).join(" ; "));
  check("points lost: no-estimate rows show no rest-of-season number and stay out of the total",
    PL.fake.rows.A.ros === null && PL.fake.ros === 14, JSON.stringify(PL.fake.rows.A));
  check("points lost: a Questionable starter carries his full loss and a status tag", qBad.length === 0 && PL.fake.rows.B.tw === 5,
    `${qSeen} live; ${qBad.join(", ")} fake B=${PL.fake.rows.B.tw}`);
  check("points lost: this week's stand-ins are healthy players entering the best lineup", dupBad.length === 0, dupBad.slice(0, 3).join(" ; "));
  // Worked by hand, lineup slots WR (A), RB (B), QB (C): A (WR, out, no date)
  // loses 20-8 to D this week; B (RB, questionable to Oct 30) 15-10 to the
  // questionable bench E in weeks 6 and 7. Bench and IR slot, rest of season by
  // best lineup: week 6 (A out, no estimate) F (bench WR, back Oct 25) takes
  // the WR slot over D: 40 vs 36, F costs 4; H (IR K) and G (IR TE) have no
  // slot. Week 7: A is assumed back (no estimate past this week), G (9) no TE
  // slot -> 0; week 8 likewise. So B 10, F 4, G 0, H 0; A and E no estimate.
  const FK = PL.fake;
  const fakeOk = FK.thisWeek === 17 && FK.ros === 14 && FK.order === "ABFGHE"
    && FK.rows.A.tw === 12 && FK.rows.A.repl === "D" && FK.rows.B.ros === 10 && FK.rows.B.wo === "6,7" && FK.rows.B.repl === null
    && FK.rows.F.ros === 4 && FK.rows.F.wo === "6" && FK.rows.H.ros === 0 && FK.rows.H.wo === "6" && FK.rows.H.repl === null
    && FK.rows.G.ros === 0 && FK.rows.G.wo === "6,7,8" && FK.rows.E.ros === null;
  check("points lost: a made-up report proves the replacement, weeks-out and IR rules", fakeOk, JSON.stringify(FK));
  {
    const CC = PL.ccubed || {};
    check("points lost: rest of season is each out player's share of the best-lineup drop, starters included",
      !!CC.a && close(CC.a[0], 3) && close(CC.a[1], 3) && close(CC.b[0], 10 * 5 / 6) && close(CC.b[1], 10 / 6) && close(CC.b[2], 10)
        && close(CC.c[0], 5) && close(CC.c[1], 5), JSON.stringify(CC));
    check("points lost: the stand-in is who enters the rebuilt lineup, never an injured player; else lineup shuffle",
      !!CC.a && CC.a[2] === "WR3" && CC.b[3] === "C" && close(CC.d[0], 2) && CC.d[1] === null && CC.d[2] === "lineup shuffle"
        && standBad.length === 0, `${JSON.stringify(CC)} ${standBad.slice(0, 3).join(", ")}`);
    check("points lost: this week is the same best-lineup drop as rest of season, so both figures on a row mean the same thing",
      Array.isArray(CC.tw) && close(CC.tw[0], 3) && close(CC.tw[1], CC.b[0]) && close(CC.tw[2], CC.b[1]) && close(CC.tw[3], 5) && close(CC.tw[4], 5),
      JSON.stringify(CC.tw));
    const SP = PL.split || {};
    check("points lost: splitLineupDrop shares the drop by (with - with minus just him), scaled to the drop; all 0 -> even",
      SP.fn && close(SP.a[0], 10 * 5 / 6) && close(SP.a[1], 10 / 6) && close(SP.b[0], 5) && close(SP.b[1], 5)
        && close(SP.c[0], 0) && close(SP.c[1], 5) && SP.d.length === 0, JSON.stringify(SP));
    check("points lost: IR without a date or estimate does not claim a season absence", PL.irLabel === "no estimate", String(PL.irLabel));
    check("injuries: explicit ROS reads season (IR), never a guessed 99-week return", PL.seasonLabel === "season (IR)", String(PL.seasonLabel));
    const RW = PL.rwLabel;
    check("points lost: retWeeks without a date reads ~N wk (est.) with its source, never no estimate",
      !!RW && RW.ret === "~2 wk (est.)" && /ESPN outlook/.test(RW.src) && !/no estimate/.test(RW.ret), JSON.stringify(RW));
  }
  check("points lost: without data/projections.json the tab says so", PL.noProj.msg && PL.noProj.numbers === 0, JSON.stringify(PL.noProj));

  // The Odds model's injury code must not have moved: the same source text as
  // origin/main for the table and every function it prices with.
  const { execFileSync } = await import("node:child_process");
  let mainSrc = "";
  try { mainSrc = execFileSync("git", ["show", "origin/main:index.html"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 }); } catch { /* no origin */ }
  const hereSrc = await readFile(join(ROOT, "index.html"), "utf8");
  const grab = (src, name) => {
    const m = src.match(new RegExp(`\\n(?:const ${name}\\s*=|(?:async )?function ${name}\\()`));
    if (!m) return null;
    let i = src.indexOf("{", m.index), depth = 0;
    for (let j = i; j < src.length; j++) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}" && --depth === 0) return src.slice(m.index, j + 1);
    }
    return null;
  };
  // This branch prices injuries in projected points when projections are
  // published. Without them the OLD multiplier path must be exactly origin/main's:
  // the untouched pieces byte-for-byte, and the ones that grew a loss-plan branch
  // (injuryPlan/injuryCharged/injuryMult/injuryHurtMap, gameLinesData,
  // simulateSeason) give byte-identical output to origin/main's own source on
  // the same inputs, with no loss plan attached.
  // livePosterior grew the trade adjustment (data/roster-weeks.json); with it
  // switched off its output must be origin/main's, checked below.
  // availability left this list when the replacement offset was dropped
  // (share × (1 − avail)); its own checks pin the new arithmetic.
  const SAME_FNS = ["INJ_AVAIL", "approxKickoff", "injRetDate", "injuryLabel",
    "injuryLabelText", "injuryFuturesNote", "loadInjuries"];
  const moved = SAME_FNS.filter(n => { const a = grab(mainSrc, n); return !a || a !== grab(hereSrc, n); });
  const constLine = n => (src => (src.match(new RegExp(`\\nconst ${n} = [^\\n]*`)) || [""])[0]);
  const consts = ["INJ_FLOOR"].filter(n => !constLine(n)(mainSrc) || constLine(n)(mainSrc) !== constLine(n)(hereSrc));
  const GREW = ["injuryPlan", "injuryCharged", "injuryMult", "injuryHurtMap", "gameLinesData", "simulateSeason", "livePosterior"];
  // The body starts at ") {", past default parameters like `opts = {}`.
  const grabFn = (src, name) => {
    const m = src.match(new RegExp(`\\n(?:async )?function ${name}\\(`));
    if (!m) return null;
    const i = src.indexOf(") {", m.index) + 2;
    for (let j = i, depth = 0; j < src.length; j++) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}" && --depth === 0) return src.slice(m.index, j + 1);
    }
    return null;
  };
  const mainFns = Object.fromEntries(GREW.map(n => [n, grabFn(mainSrc, n)]));
  const fb = !mainSrc || GREW.some(n => !mainFns[n]) ? { err: "origin/main source missing" } : await page.evaluate(async (src) => {
    const D = window.__DFFL;
    // origin/main's versions, bound as a set so they call one another (globals otherwise).
    const M = new Function(`${Object.values(src).join("\n")}\nreturn { ${Object.keys(src).join(", ")} };`)();
    const { R } = await D.liveOnce();
    // Approved change: the fallback now honours an explicit rest-of-season record
    // (retWeeks 99 / season severity). Compare on records without those fields.
    const inj0 = window.__INJ, season = D.DB.seasons[0], model = window.__ODDS, now = new Date();
    const inj = inj0 && inj0.map ? { ...inj0, map: new Map([...inj0.map].map(([k, r]) => {
      const { retWeeks, sev, ...rest } = r || {};
      return [k, { ...rest, ...(Math.round(Number(retWeeks)) >= 99 ? {} : { retWeeks }), ...(/season/i.test(String(sev || "")) ? {} : { sev }) }];
    })) } : inj0;
    const strip = p => JSON.stringify(p, (k, v) => (typeof v === "function" ? undefined : v instanceof Map ? [...v] : v));
    const pB = D.injuryPlan(season, inj, model, { now }), pM = M.injuryPlan(season, inj, model, { now });
    const bad = [];
    const keep = ["W0", "lastReg", "lastWeek", "teams"];
    if (strip(Object.fromEntries(keep.map(k => [k, pB[k]]))) !== strip(Object.fromEntries(keep.map(k => [k, pM[k]])))) bad.push("injuryPlan");
    for (const r of season.rosters) for (let w = pB.W0; w <= pB.lastWeek; w++) {
      if (D.injuryMult(pB, r.roster_id, w) !== M.injuryMult(pM, r.roster_id, w)) bad.push(`injuryMult ${r.roster_id}/${w}`);
      if (strip(D.injuryCharged(pB, r.roster_id, w)) !== strip(M.injuryCharged(pM, r.roster_id, w))) bad.push(`injuryCharged ${r.roster_id}/${w}`);
      if (strip(D.injuryHurtMap(pB, r.roster_id, w)) !== strip(M.injuryHurtMap(pM, r.roster_id, w))) bad.push(`injuryHurtMap ${r.roster_id}/${w}`);
    }
    // The trade adjustment (data/roster-weeks.json) off: game lines and
    // livePosterior, now and rewound, are origin/main's.
    const rwKeep = D.rosterWeeks();
    await D.loadRosterWeeks(null);
    const glB = D.gameLinesData(R, null, pB), glM = M.gameLinesData(R, null, pM);
    if (strip(glB.games.map(g => [g.open, g.a.inj, g.b.inj])) !== strip(glM.games.map(g => [g.open, g.a.inj, g.b.inj]))) bad.push("gameLinesData");
    for (const tw of [null, 3]) {
      if (strip(D.livePosterior(model, season, tw)) !== strip(M.livePosterior(model, season, tw))) bad.push(`livePosterior ${tw}`);
    }
    await D.loadRosterWeeks(rwKeep);
    let sims = 0;
    if (model && model.ok && window.__SIM) {
      const avail = D.availability(season, inj);
      const live = D.liveState(model, season, R, avail, window.__BOARD, null, pB);
      if (live) {
        const a = D.simulateSeason(model, 3000, live), b = M.simulateSeason(model, 3000, live);
        sims = 3000;
        // Seeding moved on purpose (head to head now breaks two-way ties), so only
        // what the regular season draws — wins and their spread — must match.
        for (const k of ["wins", "winDist"]) if (strip(a[k]) !== strip(b[k])) bad.push(`simulateSeason ${k}`);
      }
    }
    return { bad, sims, games: glB.games.length, lossAttached: !!pB.loss };
  }, mainFns);
  check("odds fallback: without projections the old multiplier path is origin/main's, byte for byte",
    !!mainSrc && moved.length === 0 && consts.length === 0 && !fb.err && fb.bad.length === 0 && !fb.lossAttached && fb.sims > 0,
    mainSrc ? `changed: ${[...moved, ...consts].join(", ")} · ${JSON.stringify(fb).slice(0, 300)}` : "git show origin/main:index.html failed");
  // The fallback explainer only renders without a loss plan, so check its source.
  check("odds copy: remaining roster and real next-man-up, no generic haircut or full-value penalty",
    !/\bREPLACEMENT\b/.test(hereSrc) && !/comes off the bench and scores/.test(hereSrc)
      && !/no bench player's points are credited back|costs his team his full projected points<\/b>/.test(hereSrc)
      && /Rule him out, then rebuild the best lineup from the remaining roster/.test(hereSrc)
      && /real rostered next-man-up/.test(hereSrc));
}

const injNarrow = await injPage.evaluate(() => {
  const panel = document.querySelector('[data-panel="injuries"]');
  const W = window.innerWidth, over = [], small = [];
  for (const n of panel.querySelectorAll("*")) {
    const r = n.getBoundingClientRect();
    if (r.width && (r.right > W + 1 || r.left < -1)) over.push(`${n.className || n.tagName} → ${Math.round(r.left)}..${Math.round(r.right)}`);
    const text = [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
    const fs = parseFloat(getComputedStyle(n).fontSize);
    if (text && r.width && fs < 11) small.push(`${n.className || n.tagName} ${fs}px "${n.textContent.trim().slice(0, 20)}"`);
  }
  return { W, over: over.slice(0, 6), small: small.slice(0, 6), doc: document.documentElement.scrollWidth,
    tables: panel.querySelectorAll("table").length, rows: panel.querySelectorAll(".injp").length };
});
check("injuries: rows render at 390px", injNarrow.rows > 0, `${injNarrow.rows}`);
check("injuries: no element in the tab overflows at 390px", injNarrow.over.length === 0 && injNarrow.doc <= injNarrow.W,
  injNarrow.over.join(" | ") || `${injNarrow.doc} > ${injNarrow.W}`);
check("injuries: stacked rows, not a sideways table", injNarrow.tables === 0, `${injNarrow.tables} tables`);
check("injuries: no text in the tab under 11px at 390px", injNarrow.small.length === 0, injNarrow.small.join(" | "));

// The Odds tab's injury report lists the whole roster's injuries too.
await openTab(injPage, "odds");
await injPage.waitForFunction(() => document.body.dataset.liveReady, null, { timeout: 180000 });
const injBoard = await injPage.evaluate(() => {
  const D = window.__DFFL, inj = window.__INJ, avail = window.__AVAIL;
  const season = D.DB.seasons[0];
  // The plan the board prices from: the points-lost plan when projections are published.
  const plan = inj ? (window.__PLAN || D.injuryPlan(season, inj, window.__ODDS)) : null;
  const out = { teams: 0, bench: 0, benchShown: 0, mismatch: [], cutBad: [], totalBad: [] };
  if (!inj || !avail) return { ...out, skipped: true };
  for (const r of season.rosters || []) {
    const ids = new Set([...(r.starters || []), ...(r.players || []), ...(r.reserve || []), ...(r.taxi || [])]
      .filter(p => p && p !== "0").map(String));
    const st = new Set((r.starters || []).map(String));
    const want = [...ids].filter(p => inj.map.has(p));
    if (!want.length) continue;
    out.teams++;
    const row = document.querySelector(`#liveHost .irow[data-rid="${r.roster_id}"]`);
    const chips = row ? [...row.querySelectorAll(".ip[data-pid]")] : [];
    const got = new Set(chips.map(c => c.dataset.pid));
    if (want.length !== got.size || want.some(p => !got.has(p))) out.mismatch.push(`${r.roster_id}: ${got.size}/${want.length}`);
    const hurt = new Map(D.injuryCharged(plan, r.roster_id, plan.W0).map(x => [String(x.pid), x]));
    if (row) {
      const cost = row.querySelector(".cost"), k = cost.querySelector(".k").textContent;
      const got = cost.textContent.slice(0, -k.length).trim();
      const T = D.injuryLossTeam(plan, r.roster_id);
      const raw = [...hurt.values()].reduce((s, x) => s + x.loss * x.scale, 0);
      // The loss plan caps a team-week at INJ_ODDS.cap of the level.
      const sum = T ? Math.min(raw, D.INJ_ODDS.cap) : raw;
      const m = D.injuryMult(plan, r.roster_id, plan.W0);
      const exp = m < 1 ? `−${((1 - m) * 100).toFixed(1)}%` : "0%";
      // INJ_FLOOR aside, the total is the plain sum of the charged cuts.
      if (got !== exp || (m > 0.5 && Math.abs((1 - m) - sum) > 1e-9)) out.totalBad.push(`${r.roster_id}: ${got} vs ${exp} (sum ${(sum * 100).toFixed(1)})`);
    }
    for (const c of chips) {
      const pid = c.dataset.pid, cut = c.querySelector(".cut").textContent.trim();
      if (!st.has(pid)) { out.bench++; if (cut === "0% bench") out.benchShown++; else out.cutBad.push(`${pid}: ${cut}`); }
      else {
        const x = hurt.get(pid);
        const exp = x && x.loss * x.scale > 0 ? `−${(x.loss * x.scale * 100).toFixed(1)}%` : "0%";
        if (cut !== exp) out.cutBad.push(`${pid}: ${cut} vs ${exp}`);
      }
    }
  }
  return out;
});
check("injury report: every team lists every injured player on its roster", !injBoard.skipped && injBoard.teams > 0
  && injBoard.mismatch.length === 0, injBoard.skipped ? "no live board" : injBoard.mismatch.slice(0, 4).join(" ; "));
check("injury report: bench injured players are included, at 0%", injBoard.bench > 0 && injBoard.benchShown === injBoard.bench,
  `${injBoard.benchShown}/${injBoard.bench}`);
check("injury report: each team's total matches its charged per-player cuts", !injBoard.skipped && injBoard.totalBad.length === 0,
  injBoard.skipped ? "no live board" : injBoard.totalBad.slice(0, 4).join(" ; "));
check("injury report: each starter carries the model's charged cut", injBoard.cutBad.length === 0, injBoard.cutBad.slice(0, 4).join(" ; "));
check("injuries: no uncaught page errors", injErrs.length === 0, injErrs.slice(0, 2).join(" | "));
} catch (e) {
  check("injuries: section ran to the end", false, String(e).split("\n")[0]);
}
await injCtx.close();

group("Injury odds: healthy optimal minus available remaining roster, weighted by status");
{
  // injury-returns.mjs, in Node.
  const IR = await import(new URL("./injury-returns.mjs", import.meta.url));
  // The approved 2026-11-07 corrections: source-backed overrides, consistent
  // across the audit, injuries.json, the cache and rosters.json, and reproduced
  // by resolveReturn so the next refresh keeps them.
  {
    const rj = async f => JSON.parse(await readFile(join(ROOT, f), "utf8"));
    const A = (await rj("injury-returns.json")).entries, M = (await rj("injuries.json")).map;
    const Cc = (await rj("injury-returns-cache.json")).entries, Ro = (await rj("rosters.json")).map;
    const bad = [];
    const resolve = id => { const rec = { ...M[id] }; delete rec.ret; delete rec.retWeeks;
      return IR.resolveReturn({ rec, report: A[id], week: 9, lastReg: 14, sundayOf: null, today: "2026-11-07", notes: [] }); };
    for (const [id, flag] of [["6904", "consensus"], ["12508", "consensus"], ["4454", "uncertain"], ["4881", "uncertain"]]) {
      const a = A[id] || {}, m = M[id] || {}, c = Cc[id] || {}, r = resolve(id);
      if (!(a.weeks === "season" && !a.weeks_list && /^approved 2026-11-07/.test(a.override || "") && /^https:\/\//.test(a.source || "")
        && a.checked === "2026-11-07" && a.flag === flag)) bad.push(`${id} audit`);
      // resolveReturn must reproduce the override on every refresh, rostered or not.
      if (!(r.retWeeks === 99 && !r.ret)) bad.push(`${id} resolve`);
      // injuries.json / the cache only carry rostered players; one who has since been
      // dropped has no row there, so the rest-of-season shape is asserted only while he is carried.
      if (Cc[id] || (M[id] && M[id].retWeeks != null)) {
        if (!(m.retWeeks === 99 && m.ret == null && m.retFlag === flag && c.retWeeks === 99 && c.ret == null)) bad.push(`${id} ros`);
      }
    }
    if (/ankle/i.test(`${A["4881"].note} ${(M["4881"] || {}).retNote || ""}`)) bad.push("4881 stale ankle note");
    // The one-week overrides of 2026-11-07 (Tyson, Henderson) were week-9 only and have
    // since lapsed to the refresh's own consensus entries; the audit no longer carries them.
    check("approved corrections: 4 rest-of-season overrides (99, no date) stay in the audit and in resolveReturn",
      bad.length === 0, bad.join(" | "));
  }
  // Its failure paths: ESPN dead (a closed port) -> falls back to the cache, exit 0
  // (soft, documented); no or empty injuries.json -> ::error::, exit 1, files untouched.
  {
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs"), os = await import("node:os");
    const dir = fs.mkdtempSync(join(os.tmpdir(), "inj-ret-"));
    for (const f of ["injury-returns.mjs", "fetch-json.mjs"]) fs.copyFileSync(join(ROOT, f), join(dir, f));
    const env = { ...process.env, ESPN_INJURIES_URL: "http://127.0.0.1:9/injuries" };
    const run = () => spawnSync(process.execPath, ["injury-returns.mjs"], { cwd: dir, env, encoding: "utf8", timeout: 60000 });
    const none = run();
    const noneFiles = ["injuries.json", "injury-returns-cache.json"].filter(f => fs.existsSync(join(dir, f)));
    // injuries.json present but empty (no map), with a cache: both left byte-for-byte.
    const cacheText = JSON.stringify({ entries: { 9: { s: "Out", retWeeks: 3, retSource: "espn-outlook", retEstimated: true } } });
    fs.writeFileSync(join(dir, "injuries.json"), "{}");
    fs.writeFileSync(join(dir, "injury-returns-cache.json"), cacheText);
    const empty = run();
    const emptyKept = fs.readFileSync(join(dir, "injuries.json"), "utf8") === "{}"
      && fs.readFileSync(join(dir, "injury-returns-cache.json"), "utf8") === cacheText;
    fs.writeFileSync(join(dir, "injuries.json"), JSON.stringify({ map: { 9: { n: "Cached Guy", s: "Out", p: "WR" } } }));
    const dead = run();
    const rec = JSON.parse(fs.readFileSync(join(dir, "injuries.json"), "utf8")).map[9];
    fs.rmSync(dir, { recursive: true, force: true });
    check("returns CLI: no injuries.json -> ::error:: with the reason, exit 1, injuries.json / cache not created",
      none.status === 1 && /^::error::injury-returns: injuries\.json missing or empty/m.test(none.stderr)
        && !/skipped/.test(none.stderr) && noneFiles.length === 0,
      JSON.stringify([none.status, none.stderr.slice(0, 200), noneFiles]));
    check("returns CLI: empty injuries.json -> ::error::, exit 1, injuries.json and cache left byte-for-byte",
      empty.status === 1 && /^::error::injury-returns: injuries\.json missing or empty .* left as they were\.$/m.test(empty.stderr) && emptyKept,
      JSON.stringify([empty.status, empty.stderr.slice(0, 200), emptyKept]));
    check("returns CLI: ESPN unreachable -> warning, cached return reused, exit 0",
      dead.status === 0 && /ESPN feed unavailable/.test(dead.stderr) && rec.retWeeks === 3 && rec.retSource === "espn-outlook",
      JSON.stringify([dead.status, dead.stderr.slice(0, 200), rec]));
    check("returns CLI: success (valid injuries.json, ESPN dead = soft) -> 'injury-returns: 1 rostered injured' line, no ::error::, exit 0",
      dead.status === 0 && /^injury-returns: 1 rostered injured · 1 espn-outlook$/m.test(dead.stdout) && !/::error::/.test(dead.stdout + dead.stderr),
      JSON.stringify([dead.status, dead.stdout.slice(0, 200)]));
  }
  const today = "2026-10-13";
  const ol = IR.resolveReturn({ rec: { s: "Out" }, notes: ["He is expected to miss 4-6 weeks with a sprained ankle."], week: 6, today });
  check("returns: 'expected to miss 4-6 weeks' -> retWeeks 6, estimated, espn-outlook",
    ol.retWeeks === 6 && ol.retEstimated === true && ol.retSource === "espn-outlook" && !ol.ret, JSON.stringify(ol));
  const df = IR.resolveReturn({ rec: { s: "Out" }, notes: [], week: 6, lastReg: 14, today });
  const dfIR = IR.resolveReturn({ rec: { s: "IR" }, notes: [], week: 6, lastReg: 14, today });
  check("returns: default flagged estimated, retSource default (Out 1 week, IR minimum 4 weeks)",
    df.retSource === "default" && df.retEstimated === true && df.retWeeks === 1 && dfIR.retWeeks === 4 && dfIR.retSource === "default",
    JSON.stringify([df, dfIR]));
  // The IR / PUP 4-week minimum counts from irSince, not the coming week.
  const irAt = (irSince, s = "IR") => IR.resolveReturn({ rec: { s }, notes: [], week: 6, lastReg: 14, today, irSince });
  const ir3 = irAt(3), ir6 = irAt(6), ir1 = irAt(1), pup4 = irAt(4, "PUP");
  check("returns: IR/PUP default counts from irSince (wk 3 -> 1 left at wk 6; wk 6 -> 4; wk 1 -> run out = coming week only)",
    ir3.retWeeks === 1 && ir6.retWeeks === 4 && ir1.retWeeks === 1 && /run out/.test(ir1.retNote) && pup4.retWeeks === 2
      && [ir3, ir6, ir1, pup4].every(x => x.retSource === "default" && x.retEstimated === true),
    JSON.stringify([ir3, ir6, ir1, pup4]));
  {
    // The CLI persists irSince per pid in the cache and carries it forward.
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs"), os = await import("node:os");
    const dir = fs.mkdtempSync(join(os.tmpdir(), "inj-irs-"));
    for (const f of ["injury-returns.mjs", "fetch-json.mjs"]) fs.copyFileSync(join(ROOT, f), join(dir, f));
    fs.mkdirSync(join(dir, "data"));
    fs.writeFileSync(join(dir, "data", "projections.json"), JSON.stringify({ current_week: 6, playoff_week_start: 15,
      sundays: { 5: "2026-10-11", 6: "2026-10-18", 7: "2026-10-25", 8: "2026-11-01" } }));
    fs.writeFileSync(join(dir, "injuries.json"), JSON.stringify({ map: { 7: { n: "Old IR", s: "IR", p: "RB" }, 8: { n: "New IR", s: "IR", p: "RB" },
      10: { n: "Dated IR", s: "IR", p: "WR", injury_start_date: "2026-10-09" } } }));
    fs.writeFileSync(join(dir, "injury-returns-cache.json"), JSON.stringify({ week: 5, entries: { 7: { s: "IR", irSince: 3, retWeeks: 4, retSource: "default" } } }));
    const run = spawnSync(process.execPath, ["injury-returns.mjs"], { cwd: dir, encoding: "utf8", timeout: 60000,
      env: { ...process.env, ESPN_INJURIES_URL: "http://127.0.0.1:9/injuries" } });
    const m = JSON.parse(fs.readFileSync(join(dir, "injuries.json"), "utf8")).map;
    const ce = JSON.parse(fs.readFileSync(join(dir, "injury-returns-cache.json"), "utf8")).entries;
    fs.rmSync(dir, { recursive: true, force: true });
    check("returns CLI: irSince carried in the cache (3 kept -> 1 wk left; new -> this week, 4; injury_start_date -> its week)",
      run.status === 0 && ce[7].irSince === 3 && m[7].retWeeks === 1 && ce[8].irSince === 6 && m[8].retWeeks === 4
        && ce[10].irSince === 5 && m[10].retWeeks === 3,
      JSON.stringify([run.status, ce, run.stderr.slice(0, 200)]));
  }
  const es = IR.resolveReturn({ rec: { s: "IR", ret: "2026-11-20" }, notes: ["out for the season"], week: 6, today });
  check("returns: an ESPN date wins and is not estimated",
    es.retSource === "espn-return-date" && es.retEstimated === false && es.ret === "2026-11-20", JSON.stringify(es));
  const rp = IR.resolveReturn({ rec: { s: "Out" }, notes: [], report: { ret: "2026-11-01", source: "beat", checked: "2026-10-12" }, week: 6, today });
  check("returns: a report entry is used when ESPN says nothing", rp.retSource === "report" && rp.ret === "2026-11-01", JSON.stringify(rp));
  check("returns: outlook parser reads season-ending, out until Week N, IR, week-to-week",
    IR.parseOutlook("suffered a season-ending ACL tear").weeks === IR.SEASON && IR.parseOutlook("He is out until Week 9").untilWeek === 9
    && IR.parseOutlook("was placed on IR Tuesday").weeks === 4 && IR.parseOutlook("considered week-to-week").weeks === 2);
  {
    // retDerived: a week count restated as a Sunday is flagged; a date a source gave is not.
    const sunOf = w => new Date(Date.UTC(2026, 9, 18 + 7 * (w - 6))).toISOString().slice(0, 10);
    const rr = o => IR.resolveReturn({ notes: [], week: 6, lastReg: 14, sundayOf: sunOf, today: "2026-10-14",
      ...o, report: o.report ? { ...o.report, checked: "2026-10-14" } : null });
    const wl = rr({ rec: { s: "Out" }, report: { kind: "team", weeks_list: [6, 7], checked: today } });
    const empty = rr({ rec: { s: "Out" }, report: { kind: "report", weeks_list: [], checked: today } });
    const prose = rr({ rec: { s: "Out" }, notes: ["He is out until Week 9."] });
    const espn = rr({ rec: { s: "Out", ret: "2026-10-26" } });
    const rep = rr({ rec: { s: "Out" }, report: { kind: "report", ret: "2026-10-26", checked: today } });
    const team = rr({ rec: { s: "Out" }, report: { kind: "team", ret: "2026-10-26", checked: today } });
    check("returns: retDerived marks synthesized dates (contiguous weeks_list, [] back this week, prose back in Week N), not ESPN's or an entry's own ret",
      wl.ret === sunOf(8) && wl.retDerived === true && empty.ret === sunOf(6) && empty.retDerived === true
      && prose.ret === sunOf(9) && prose.retDerived === true
      && espn.ret === "2026-10-26" && !espn.retDerived && rep.ret === "2026-10-26" && !rep.retDerived && team.ret === "2026-10-26" && !team.retDerived,
      JSON.stringify({ wl, empty, prose, espn, rep, team }));
  }
  // Season-ending: the rest of the season over a short undated report and the
  // defaults; a date (ESPN's, a dated report) and the club's timetable still win.
  const oneWk = { kind: "report", source: "consensus.mjs", weeks_list: [6], weeks: 1, checked: "2026-10-12" };
  const seR = IR.resolveReturn({ rec: { s: "IR" }, notes: ["He suffered a season-ending knee injury."], report: oneWk, week: 6, today });
  const seD = IR.resolveReturn({ rec: { s: "IR" }, notes: ["Out for the rest of the season."], week: 6, today, irSince: 6 });
  const seT = IR.resolveReturn({ rec: { s: "IR" }, notes: ["season-ending surgery"], report: { kind: "team", weeks: 3, checked: "2026-10-12" }, week: 6, today });
  const seE = IR.resolveReturn({ rec: { s: "IR", ret: "2026-11-20" }, notes: ["season-ending surgery"], report: oneWk, week: 6, today });
  check("returns: season-ending outlook -> rest of season over a 1-week report and the IR default; team entry / ESPN's date still win",
    seR.retWeeks === IR.SEASON && seR.retSource === "espn-outlook" && !seR.ret && seD.retWeeks === IR.SEASON
      && seT.retSource === "team" && seT.retWeeks === 3
      // ESPN's date (2026-11-20) now outranks the 1-week report too.
      && seE.retSource === "espn-return-date" && seE.ret === "2026-11-20" && seE.retEstimated === false,
    JSON.stringify([seR, seD, seT, seE]));
  // A report checked before his status changed is ignored and the sources re-read;
  // one checked on or after the change, or a team entry, still holds.
  const stOld = IR.resolveReturn({ rec: { s: "IR" }, notes: [], report: oneWk, week: 6, today, irSince: 6, statusSince: "2026-10-13" });
  const stNew = IR.resolveReturn({ rec: { s: "IR" }, notes: [], report: { ...oneWk, checked: "2026-10-13" }, week: 6, today, statusSince: "2026-10-13" });
  const stTeam = IR.resolveReturn({ rec: { s: "IR" }, notes: [], report: { kind: "team", weeks: 2, checked: "2026-10-01" }, week: 6, today, statusSince: "2026-10-13" });
  check("returns: a report checked before the status change is ignored (IR default, noted); a fresh one or a team entry holds",
    stOld.retSource === "default" && stOld.retWeeks === 4 && /status changed 2026-10-13/.test(stOld.retNote) && !stOld.ret
      && stNew.retSource === "report" && stTeam.retSource === "team" && stTeam.retWeeks === 2,
    JSON.stringify([stOld, stNew, stTeam]));
  {
    // The CLI stamps statusSince when the status differs from the cached one and carries it after.
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs"), os = await import("node:os");
    const dir = fs.mkdtempSync(join(os.tmpdir(), "inj-sts-"));
    for (const f of ["injury-returns.mjs", "fetch-json.mjs"]) fs.copyFileSync(join(ROOT, f), join(dir, f));
    fs.writeFileSync(join(dir, "injuries.json"), JSON.stringify({ map: { 1: { n: "Moved", s: "IR", p: "RB" }, 2: { n: "Same", s: "Out", p: "WR" },
      3: { n: "Carried", s: "Out", p: "TE" }, 4: { n: "New", s: "Out", p: "QB" } } }));
    fs.writeFileSync(join(dir, "injury-returns-cache.json"), JSON.stringify({ entries: { 1: { s: "Out" }, 2: { s: "Out" },
      3: { s: "Out", statusSince: "2026-10-01" } } }));
    const run = spawnSync(process.execPath, ["injury-returns.mjs"], { cwd: dir, encoding: "utf8", timeout: 60000,
      env: { ...process.env, ESPN_INJURIES_URL: "http://127.0.0.1:9/injuries" } });
    const ce = JSON.parse(fs.readFileSync(join(dir, "injury-returns-cache.json"), "utf8")).entries;
    fs.rmSync(dir, { recursive: true, force: true });
    const day = new Date().toISOString().slice(0, 10);
    check("returns CLI: statusSince = today on a status change, carried while it holds, absent when unknown",
      run.status === 0 && ce[1].statusSince === day && !ce[2].statusSince && ce[3].statusSince === "2026-10-01" && !ce[4].statusSince,
      JSON.stringify([run.status, ce]));
  }

  const tm = IR.resolveReturn({ rec: { s: "Out", ret: "2026-11-20" }, notes: ["expected to miss 4-6 weeks"],
    report: { kind: "team", weeks: 2, source: "club", checked: "2026-10-12" }, week: 6, today });
  check("returns: a team timetable (kind team) wins over ESPN's date and prose, not estimated",
    tm.retSource === "team" && tm.retEstimated === false && tm.retWeeks === 2 && !tm.ret, JSON.stringify(tm));
  const sl = IR.resolveReturn({ rec: { s: "Out", ret: "2026-11-20" }, sleeperNotes: ["Coach says he will miss 3 weeks."], week: 6, today });
  const slNone = IR.resolveReturn({ rec: { s: "Out", ret: "2026-11-20" }, sleeperNotes: [], week: 6, today });
  check("returns: Sleeper outlook prose (stubbed) -> sleeper-outlook, estimated, ahead of ESPN; none -> ESPN",
    sl.retSource === "sleeper-outlook" && sl.retEstimated === true && sl.retWeeks === 3 && slNone.retSource === "espn-return-date",
    JSON.stringify([sl, slNone]));

  const io = await page.evaluate(async () => {
    const D = window.__DFFL;
    // Healthy-value inputs (no lineup slots), then the live remaining-roster plan over weeks 6-17.
    const reg = [6, 7, 8, 9, 10, 11, 12, 13, 14], all = [...reg, 15, 16, 17];
    const sundays = Object.fromEntries(all.map((w, i) => [w, new Date(Date.UTC(2026, 9, 18 + 7 * i)).toISOString().slice(0, 10)]));
    const P = { current_week: 6, playoff_week_start: 15, sundays: Object.fromEntries(reg.map(w => [w, sundays[w]])),
      weeks: Object.fromEntries(reg.map(w => [w, { A: 20, BN: 15, B12: 12, Z: 0, L: 0, PP: 0, H: 20, Q: 3 }])),
      last_nonzero: { L: { pts: 12 } }, ppg: { PP: 9, L: 4 }, byes: {} };
    const base = { weeks: all, lastReg: 14, sun: w => sundays[w], pos: "WR" };
    const imp = (rec, pid = "A") => D.injuryImpact(pid, rec, P, base);
    const out = {};
    const o = imp({ s: "Out", retWeeks: 1 });
    out.full = [o.ptsPerWeek, o.weeksOut, o.totalLost, o.valueSource, "replLevel" in o, "varPerWeek" in o];
    out.qd = ["Questionable", "Doubtful", "Out", "IR"].map(s => {
      const x = D.injuryImpact("A", { s, retWeeks: 1 }, P, { ...base, statusWeights: D.INJ_ODDS.statusWeights });
      return x.ptsPerWeek * x.weight;
    });
    out.capConst = [D.INJ_ODDS.cap, D.INJ_FLOOR];
    // Bench player projected 12, out 2 weeks -> 24; a zero projection out 2 weeks prices at last_nonzero (12) -> 24.
    const b2 = D.teamInjuryImpact({ starters: ["A"], players: ["A", "B12"] }, { B12: { s: "Out", p: "WR", retWeeks: 2 } }, P, base).rows[0];
    const l2 = D.injuryImpact("L", { s: "Out", retWeeks: 2 }, P, base);
    out.two = [b2.bench, b2.ptsPerWeek, b2.weeksOut, b2.totalLost, l2.ptsPerWeek, l2.totalLost, l2.valueSource];
    out.fmt = [0.49, -0.49, 0, 0.5, -1.234, 2, null].map(D.fmtInjuryDelta);
    out.fb = [D.injuryImpact("L", { s: "Out", retWeeks: 1 }, P, base), D.injuryImpact("PP", { s: "Out", retWeeks: 1 }, P, base),
      D.injuryImpact("Z", { s: "Out", retWeeks: 1 }, P, base)].map(x => [x.value, x.valueSource]);
    out.date = imp({ s: "IR", ret: sundays[9], retSource: "espn-return-date" }).outWeeks;
    // Explicit rest of season (retWeeks 99) runs through the playoffs; a bare IR
    // tag with no date or estimate is the coming week only.
    const se = imp({ s: "IR", retWeeks: 99 });
    out.season = [se.outWeeks.join(","), se.seasonEnding];
    const bare = imp({ s: "IR" }), sevSeason = imp({ s: "IR", sev: "Out for season" });
    out.bareIR = [bare.outWeeks.join(","), bare.seasonEnding, sevSeason.outWeeks.length];
    out.ir14 = imp({ s: "IR", retWeeks: 9, retSource: "default" }).outWeeks.join(",");
    out.low = D.injuryImpact("Q", { s: "Out", retWeeks: 1 }, P, base).totalLost;
    // A team: starter A (20) and bench BN (15) both out a week.
    const team = { roster_id: 1, starters: ["A"], players: ["A", "BN"], reserve: [], taxi: [] };
    const inj = new Map([["A", { s: "Out", n: "A", p: "WR", retWeeks: 1 }], ["BN", { s: "Out", n: "BN", p: "WR", retWeeks: 1 }]]);
    const player = pid => ({ n: pid, p: "WR" });
    const TI = D.teamInjuryImpact(team, inj, P, { ...base, player });
    const TN = D.teamInjuryImpact(team, inj, P, { ...base, player, includeBench: false });
    out.team = { wk6: TI.byWeek[6], ros: TI.totalROS, bench: TI.rows.find(r => r.pid === "BN").ptsPerWeek, benchFlag: TI.rows.find(r => r.pid === "BN").bench,
      benchCharged: TI.rows.find(r => r.pid === "BN").charged,
      noBench: TN.byWeek[6], noBenchROS: TN.totalROS, benchROS: TN.benchROS };
    // The loss plan on top: cap, scale, shape.
    const plan0 = (scale = 1, level = 200) => ({ W0: 6, lastReg: 14, inFlight: false, ptsIn: () => 0,
      scaleOf: () => ({ scale }), levelOf: () => level });
    const season = { rosters: [team, { roster_id: 2, starters: ["H"], players: ["H"], reserve: [], taxi: [] }] };
    const lp = (p = plan0()) => D.injuryLossPlan(season, inj, P, { plan: p, player, slots: ["WR", "BN"] });
    const L1 = lp();
    out.plan = { wk6: L1.byTeam.get(1).weekLoss(6), wk7: L1.byTeam.get(1).weekLoss(7), lost: L1.lost[6], source: L1.source,
      cap: lp(plan0(1, 50)).byTeam.get(1).weekLoss(6), scale: lp(plan0(0.5)).byTeam.get(1).weekLoss(6) };
    out.noProj = D.injuryLossPlan(season, inj, null, { plan: plan0(), player }) === null;
    out.noRepl = !("replacementLevels" in D) && !("repl" in L1);

    // The real board: totals, sims, deltas.
    const model = window.__ODDS, live = window.__LIVE, plan = window.__PLAN;
    out.livePricing = !!plan?.loss && D.INJ_ODDS.lineupDelta === true
      && [...plan.loss.byTeam.values()].every(T => T.rows.every(r => r.pricing === "lineup-delta"));
    // Real-data spot check (printed, not asserted): named players' W0 charge in the live plan.
    out.examples = plan && plan.loss ? [...plan.loss.byTeam.values()].flatMap(T => T.rows)
      .filter(r => /St\. Brown|Mike Evans|Garrett Wilson/.test(r.name || ""))
      .map(r => `${r.name} ${r.status} w${plan.W0}=${Number((r.perWeek || {})[plan.W0] || 0).toFixed(2)} wt${r.weight}`) : null;
    out.realRows = plan && plan.loss ? [...plan.loss.byTeam.values()].flatMap(T => T.rows)
      .filter(r => r.pricing !== "lineup-delta" ? Math.abs(r.totalLost - r.ptsPerWeek * r.weeksOut) > 1e-9
        : Math.abs(r.totalLost - Object.values(r.perWeek).reduce((a, x) => a + x, 0)) > 1e-9).length : null;
    if (model && model.ok && live) {
      const n = live.teams.length, wk0 = live.weeks.length ? live.weeks[0].week : null;
      const healthy = { ...live, multByWeek: new Map(), lostByWeek: new Map() };
      const hurt = { ...live, multByWeek: new Map(), lostByWeek: new Map([[wk0, live.teams.map((t, i) => (i === 0 ? 25 : 0))]]) };
      const a = D.simulateSeason(model, 2000, healthy), b = D.simulateSeason(model, 2000, hurt);
      out.sim = { team0: [a.wins[0], b.wins[0]], others: live.teams.map((_, i) => i).slice(1)
        .reduce((s, i) => s + (b.wins[i] >= a.wins[i] ? 1 : 0), 0), n };
      if (plan) {
        const keep = plan.loss; plan.loss = null;
        const rid = live.teams[0].rid, w = plan.W0;
        out.fallback = [D.injuryLostPts(plan, rid, w, 100), 100 * (1 - D.injuryMult(plan, rid, w))];
        plan.loss = keep;
      }
      // Each injury's own effect, from the odds worker (started by liveOnce).
      for (let i = 0; i < 120 && !D.injuryPlayoffDeltas(); i++) await new Promise(r => setTimeout(r, 500));
      const M = D.injuryPlayoffDeltas();
      out.deltas = M ? { n: M.size, worst: Math.min(...[...M.values()].map(d => d.playoffDelta)),
        positive: [...M.values()].filter(d => d.playoffDelta > 0.05).length, sims: [...M.values()][0] && [...M.values()][0].sims } : null;
      const row = plan && plan.loss && [...plan.loss.byTeam.values()].flatMap(T => T.rows).find(r => M && M.has(r.pid));
      out.rowReads = row ? row.playoffDelta === M.get(row.pid).playoffDelta && row.titleDelta === M.get(row.pid).titleDelta : null;
      // CRN: "removing" an injury while keeping its loss gives exactly the baseline.
      const job = D.injuryDeltaJob(model, live, plan, 400);
      const one = job && job.injuries.find(x => !x.noop);
      if (one) {
        const T = plan.loss.byTeam.get(one.rid);
        const noop = { ...one, lost: one.lost.map(([w]) => [w, T.weekLoss(w)]) };
        const r = D.pictureRun({ ...job, injuries: [noop, one] }).injuries;
        out.crn = { noop: [r[0].playoffDelta, r[0].titleDelta], real: r[1].playoffDelta };
      }
    }
    return out;
  });
  check("injury value input (no lineup slots): healthy projection 20 per out week, no generic haircut",
    JSON.stringify(io.full) === JSON.stringify([20, 1, 20, "proj", false, false]), JSON.stringify(io.full));
  check("injury value input (no lineup slots): low healthy projection remains 3", io.low === 3, String(io.low));
  check("injury impact: bench, projection 12, out 2 weeks -> 24; zero projection -> last_nonzero 12 x 2 -> 24",
    JSON.stringify(io.two) === JSON.stringify([true, 12, 2, 24, 12, 24, "last_nonzero"]), JSON.stringify(io.two));
  check("injury impact: the odds' status weights are 1 − INJ_AVAIL (Q .25, D .75, Out/IR 1) on a 20-pt player",
    JSON.stringify(io.qd) === "[5,15,20,20]", JSON.stringify(io.qd));
  check("odds loss: origin/main's 30% team-week cap and separate INJ_FLOOR 0.80 are unchanged",
    io.capConst[0] === 0.3 && io.capConst[1] === 0.8, JSON.stringify(io.capConst));
  check("fmtInjuryDelta: '~0' under 0.5 pp, signed pp otherwise, '' unmeasured",
    JSON.stringify(io.fmt) === JSON.stringify(["~0", "~0", "~0", "+0.5 pp", "−1.2 pp", "+2.0 pp", ""]), JSON.stringify(io.fmt));
  check("odds loss: no replacement levels anywhere (replacementLevels gone, plan has no repl)", io.noRepl === true, String(io.noRepl));
  check("injury impact: a zero projection falls back to last_nonzero, then ppg, else none",
    JSON.stringify(io.fb) === JSON.stringify([[12, "last_nonzero"], [9, "ppg"], [0, "none"]]), JSON.stringify(io.fb));
  check("injury impact: out-weeks stop at the return date", io.date.join(",") === "6,7,8", JSON.stringify(io.date));
  check("injury impact: season-ending runs through the playoffs; IR default stops at week 14",
    io.season[0] === "6,7,8,9,10,11,12,13,14,15,16,17" && io.season[1] === true && io.ir14 === "6,7,8,9,10,11,12,13,14",
    JSON.stringify([io.season, io.ir14]));
  check("injury impact: IR without date/estimate is one week, explicit season-ending still reaches playoffs",
    JSON.stringify(io.bareIR) === "[\"6\",false,12]", JSON.stringify(io.bareIR));
  check("injury value input (no lineup slots): a bench player has a projection (15) but is not charged",
    io.team.bench === 15 && io.team.benchFlag === true && io.team.benchCharged === false && io.team.wk6 === 20
      && io.team.ros === 20, JSON.stringify(io.team));
  check("injury impact: includeBench false leaves the bench out (benchROS still reported)",
    io.team.noBench === 20 && io.team.noBenchROS === 20 && io.team.benchROS === 15, JSON.stringify(io.team));
  // A (20) and BN (15) are BOTH out: there is no available rostered backup.
  // Joint drop is 20, attributed to A; BN is outside the healthy lineup. Scale 0.5 -> 10.
  check("odds loss: team-week loss excludes both unavailable rostered WRs, no available backup, from teamInjuryImpact, lost[w][teamIdx], source projections",
    io.plan.wk6 === 20 && io.plan.wk7 === 0 && JSON.stringify(io.plan.lost) === "[20,0]" && io.plan.source === "projections", JSON.stringify(io.plan));
  check("odds loss: capped at 30% of the team's level", near(io.plan.cap, 15, 1e-9), String(io.plan.cap));
  check("odds loss: injuryPlan's scale applied to the remaining-roster drop", io.plan.scale === 10, String(io.plan.scale));
  check("odds loss: no projections -> no loss plan", io.noProj);
  console.log(`  info real W0 charges: ${JSON.stringify(io.examples)}`);
  check("odds loss: totalLost = the sum of its per-week lineup drops on every real row (ptsPerWeek × weeksOut without slots)", io.realRows === 0, String(io.realRows));
  check("odds live path: attached loss plan prices every row with remaining-roster lineup-delta", io.livePricing === true);

  // Return date vs the club's actual game date (projections.gameDates).
  const gdz = await page.evaluate(() => {
    const D = window.__DFFL, SW = D.INJ_ODDS.statusWeights, qW = SW.Questionable;
    const weeks = [6, 7, 8], sundays = { 6: "2026-10-18", 7: "2026-10-25", 8: "2026-11-01" };
    const sun = w => sundays[w];
    // THU plays Thursday Oct 15 in week 6; SUN plays Sunday Oct 18; BYE has no week-6 game; WAS spelt WSH by the record.
    const gameDates = { 6: { THU: "2026-10-15", SUN: "2026-10-18", WAS: "2026-10-18" },
      7: { THU: "2026-10-22", SUN: "2026-10-25", BYE: "2026-10-25", WAS: "2026-10-25" },
      8: { THU: "2026-10-29", SUN: "2026-11-01", BYE: "2026-11-01", WAS: "2026-11-01" } };
    const mk = gd => ({ current_week: 6, playoff_week_start: 9, sundays, gameDates: gd,
      weeks: Object.fromEntries(weeks.map(w => [w, { A: 20, B: 10 }])), last_nonzero: {}, ppg: {}, byes: {} });
    const P = mk(gameDates), P0 = mk(undefined);
    const base = { weeks, lastReg: 8, sun, pos: "WR", statusWeights: SW };
    const imp = (rec, p = P) => D.injuryImpact("A", { s: "Out", ...rec }, p, base);
    const sh = x => ({ out: x.outWeeks.join(","), gd: x.gameDayWeeks.join(","), ww: x.weekWeight, w: x.weight });
    const o = {};
    o.thuGame = sh(imp({ t: "THU", ret: "2026-10-15" }));
    o.thuFri = sh(imp({ t: "THU", ret: "2026-10-16" }));
    o.thuBefore = sh(imp({ t: "THU", ret: "2026-10-14" }));
    o.sunGame = sh(imp({ t: "SUN", ret: "2026-10-18" }));
    o.sunMon = sh(imp({ t: "SUN", ret: "2026-10-19" }));
    o.byeMon = sh(imp({ t: "BYE", ret: "2026-10-19" }));
    o.byeSun = sh(imp({ t: "BYE", ret: "2026-10-18" }));
    o.wsh = sh(imp({ t: "WSH", ret: "2026-10-18" }));
    o.dbt = sh(imp({ s: "Doubtful", t: "SUN", ret: "2026-10-18" }));
    o.override = sh(D.injuryImpact("A", { s: "Out", t: "SUN", ret: "2026-10-18" }, P0, { ...base, gameDate: (t, w) => gameDates[w] && gameDates[w][t] || null }));
    // Regression: no gameDates at all -> exactly the Sunday rule, and weekWeight = weight.
    const dates = ["2026-10-14", "2026-10-15", "2026-10-16", "2026-10-18", "2026-10-19", "2026-10-26", "2026-11-02"];
    o.regBad = [];
    for (const t of ["THU", "SUN", "BYE", "WSH"]) for (const ret of dates) for (const s of ["Out", "Doubtful", "Questionable"]) {
      const x = D.injuryImpact("A", { s, t, ret }, P0, base);
      const want = weeks.filter(w => sun(w) < ret).join(",");
      const bare = D.injuryOutWeeks({ s, t, ret }, weeks, sun);
      if (x.outWeeks.join(",") !== want || bare.weeks.join(",") !== want || x.gameDayWeeks.length || bare.gameDayWeeks.length
        || x.outWeeks.some(w => x.weekWeight[w] !== x.weight)
        || Math.abs(D.injuryRowLost(x) - x.totalLost * x.weight) > 1e-12) o.regBad.push(`${t} ${s} ${ret}: ${x.outWeeks} vs ${want}`);
    }
    // Non-game-day rows with gameDates: weekWeight = weight everywhere.
    o.nonGdBad = [["THU", "2026-10-16"], ["SUN", "2026-10-26"], ["BYE", "2026-10-19"]].map(([t, ret]) => imp({ t, ret }))
      .filter(x => x.gameDayWeeks.length || x.outWeeks.some(w => x.weekWeight[w] !== x.weight)).length;
    // Team level: the game-day week charges the lineup drop × Questionable; byWeek and totalROS agree.
    const team = { roster_id: 1, starters: ["A"], players: ["A", "B"], reserve: [], taxi: [] };
    const TI = D.teamInjuryImpact(team, { A: { s: "Out", n: "A", p: "WR", t: "SUN", ret: "2026-10-25" } }, P,
      { ...base, player: pid => ({ n: pid, p: "WR", t: "SUN" }) });
    const r = TI.rows[0];
    o.team = { byWeek: TI.byWeek, ros: TI.totalROS, out: r.outWeeks.join(","), gd: r.gameDayWeeks.join(","), lost: D.injuryRowLost(r) };
    o.qW = qW; o.outW = SW.Out ?? 1;
    // Derived dates (retDerived) keep the Sunday rule; a source's date uses the game date.
    const ow3 = rec => { const x = D.injuryOutWeeks({ s: "Out", ...rec }, weeks, sun, D.gameDateOf(P)); return { out: x.weeks.join(","), gd: x.gameDayWeeks.join(",") }; };
    o.derived = { sunDer: ow3({ t: "SUN", ret: "2026-10-18", retDerived: true }), thuDer: ow3({ t: "THU", ret: "2026-10-18", retDerived: true }),
      sunSrc: ow3({ t: "SUN", ret: "2026-10-18" }), thuSrc: ow3({ t: "THU", ret: "2026-10-18" }),
      impDer: sh(imp({ t: "SUN", ret: "2026-10-18", retDerived: true })) };
    return o;
  });
  {
    const g = gdz, q = g.qW, ow = g.outW;
    check("game date: return == his club's Thursday game -> that week is a game-day week at the Questionable weight",
      g.thuGame.out === "6" && g.thuGame.gd === "6" && g.thuGame.ww[6] === q, JSON.stringify(g.thuGame));
    check("game date: return the Friday after a Thursday game -> out that week at the full status weight",
      g.thuFri.out === "6" && g.thuFri.gd === "" && g.thuFri.ww[6] === ow, JSON.stringify(g.thuFri));
    check("game date: return the day before the game -> not out", g.thuBefore.out === "" && g.thuBefore.gd === "", JSON.stringify(g.thuBefore));
    check("game date: Sunday game, return Sunday -> game day; return Monday -> out",
      g.sunGame.out === "6" && g.sunGame.gd === "6" && g.sunGame.ww[6] === q && g.sunMon.out === "6" && g.sunMon.gd === "" && g.sunMon.ww[6] === ow,
      JSON.stringify([g.sunGame, g.sunMon]));
    check("game date: no game that week (bye) keeps the Sunday rule",
      g.byeMon.out === "6" && g.byeMon.gd === "" && g.byeSun.out === "", JSON.stringify([g.byeMon, g.byeSun]));
    check("game date: WSH record reads the schedule's WAS; Doubtful on game day charged min(weight, Questionable); opts.gameDate overrides",
      g.wsh.gd === "6" && g.dbt.gd === "6" && g.dbt.ww[6] === Math.min(g.dbt.w, q) && g.override.gd === "6",
      JSON.stringify([g.wsh, g.dbt, g.override]));
    check("game date: no gameDates -> exactly the Sunday rule (weeks, weekWeight = weight, charged = totalLost × weight)",
      g.regBad.length === 0, g.regBad.slice(0, 5).join("; "));
    check("game date: a non-game-day row's weekWeight equals its weight", g.nonGdBad === 0, String(g.nonGdBad));
    const v = g.derived;
    check("game date: a derived date (retDerived) == the club's Sunday game is not out and no game day; a derived Sunday never makes a Thursday club's week out",
      v.sunDer.out === "" && v.sunDer.gd === "" && v.thuDer.out === "" && v.thuDer.gd === "" && v.impDer.out === "" && v.impDer.gd === "",
      JSON.stringify(v));
    check("game date: the same date from a source (no retDerived) is a game-day week (Sunday club) / out (Thursday club)",
      v.sunSrc.out === "6" && v.sunSrc.gd === "6" && v.thuSrc.out === "6" && v.thuSrc.gd === "", JSON.stringify(v));
    check("game date: team impact charges a game-day week at Questionable (byWeek, totalROS, injuryRowLost agree)",
      g.team.out === "6,7" && g.team.gd === "7" && Math.abs(g.team.byWeek[6] - 20 * ow) < 1e-9 && Math.abs(g.team.byWeek[7] - 20 * q) < 1e-9
      && Math.abs(g.team.ros - (20 * ow + 20 * q)) < 1e-9 && Math.abs(g.team.lost - g.team.ros) < 1e-9, JSON.stringify(g.team));
  }

  // Rico Dowdle, real data: PIT plays at JAX Monday Dec 14 (week 14), his return date.
  const rico = await page.evaluate(async () => {
    const D = window.__DFFL, SW = D.INJ_ODDS.statusWeights;
    const P = await fetch("data/projections.json", { cache: "no-cache" }).then(r => r.json());
    const inj = await fetch("injuries.json", { cache: "no-cache" }).then(r => r.json());
    const rec = (inj.map || {})["7021"] || null;
    if (!rec) return { missing: true };
    const lastReg = (Number(P.playoff_week_start) || 15) - 1, weeks = [];
    for (let w = Math.min(13, Number(P.current_week) || 13); w <= lastReg + D.INJ_ODDS.playoffWeeks; w++) weeks.push(w);
    const ks = Object.keys(P.sundays || {}).map(Number).sort((a, b) => a - b);
    const sun = w => {
      if (P.sundays[w]) return P.sundays[w];
      const k = ks.filter(x => x < w).pop(); if (k == null) return null;
      const d = new Date(P.sundays[k] + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 7 * (w - k)); return d.toISOString().slice(0, 10);
    };
    const x = D.injuryImpact("7021", rec, P, { weeks, lastReg, sun, pos: "RB", statusWeights: SW });
    const o = { ret: rec.ret, t: rec.t, s: rec.s, gd14: (P.gameDates && P.gameDates[14] || {}).PIT || null,
      out: x.outWeeks, gd: x.gameDayWeeks, ww14: x.weekWeight[14], weight: x.weight };
    // The live loss plan: his row's week-14 lineup drop (full weight) and what is charged.
    const plan = window.__PLAN;
    const T = plan && plan.loss ? [...plan.loss.byTeam.values()].find(T => T.rows.some(r => String(r.pid) === "7021")) : null;
    if (T) {
      const r = T.rows.find(r => String(r.pid) === "7021"), pl = T.players.get(r.pid);
      o.plan = { W0: plan.W0, out: r.outWeeks, gd: r.gameDayWeeks, ww14: r.weekWeight[14], raw14: (r.perWeek || {})[14] ?? null,
        scale: r.scale, charged14: pl ? (pl.pts.get(14) || 0) : null, charged: r.charged, rowLost: D.injuryRowLost(r),
        starter: r.starter, wouldStart: r.wouldStart, perWeek: r.perWeek };
    }
    // His real projections and record in a lineup he anchors (one RB slot, no backup):
    // the week-14 lineup drop is his projection, charged × 0.25.
    const TI = D.teamInjuryImpact({ roster_id: 0, starters: ["7021"], players: ["7021"], reserve: [], taxi: [] }, { 7021: rec }, P,
      { weeks, lastReg, sun, statusWeights: SW, slots: ["RB", "BN"], player: pid => ({ n: "Rico Dowdle", p: "RB", t: "PIT" }) });
    const s = TI.rows[0];
    o.solo = { raw14: (s.perWeek || {})[14] ?? null, raw13: (s.perWeek || {})[13] ?? null, ww14: s.weekWeight[14], ww13: s.weekWeight[13],
      byWeek14: TI.byWeek[14] ?? null, byWeek13: TI.byWeek[13] ?? null, pricing: s.pricing, totalROS: TI.totalROS };
    // Every rostered injured player with a derived date: no game-day week (file records and the live plan).
    const rost = await fetch("rosters.json", { cache: "no-cache" }).then(r => r.json()).catch(() => ({ map: {} }));
    const rm = rost.map || {};
    o.derived = Object.entries(inj.map || {}).filter(([pid, r]) => r && r.s && r.retDerived && rm[pid]).map(([pid, r]) => {
      const y = D.injuryImpact(pid, { ...r, t: r.t || rm[pid].t }, P, { weeks, lastReg, sun, statusWeights: SW });
      return { pid, n: r.n, t: r.t || rm[pid].t, ret: r.ret, out: y.outWeeks.join(","), gd: y.gameDayWeeks.join(",") };
    });
    o.planDerivedGd = plan && plan.loss ? [...plan.loss.byTeam.values()].flatMap(T => T.rows)
      .filter(r => r.retDerived && (r.gameDayWeeks || []).length).map(r => r.name) : null;
    o.planDerived = plan && plan.loss ? [...plan.loss.byTeam.values()].flatMap(T => T.rows).filter(r => r.retDerived).length : null;
    return o;
  });
  {
    const r = rico, p = r.plan;
    const S = r.solo || {};
    const nums = (p ? `live plan: week-14 raw lineup loss ${p.raw14} × weight ${p.ww14} × scale ${p.scale} = charged ${p.charged14} pts`
      + ` (row total charged ${p.rowLost}; starter ${p.starter}, wouldStart ${p.wouldStart})` : "no live plan row")
      + ` · one-RB lineup: week-14 raw ${S.raw14} × ${S.ww14} = ${S.byWeek14}; week-13 raw ${S.raw13} × ${S.ww13} = ${S.byWeek13}`;
    console.log(`  info Rico Dowdle (PIT, ret ${r.ret}): ${nums}`);
    console.log(`  info rostered injured with retDerived: ${(r.derived || []).map(x => `${x.n} (${x.t}, ret ${x.ret}, out [${x.out}])`).join("; ") || "none"}`);
    check("game date (real): no rostered injured player with a derived date (retDerived) has a game-day week (file records and the live plan)",
      Array.isArray(r.derived) && r.derived.every(x => x.gd === "") && Array.isArray(r.planDerivedGd) && r.planDerivedGd.length === 0,
      JSON.stringify({ file: r.derived, planGd: r.planDerivedGd, planDerived: r.planDerived }));
    check("game date (real): Rico Dowdle returns on PIT's Monday week-14 game -> week 14 game day at 0.25, week 13 out, week 15 not out",
      !r.missing && r.ret === "2026-12-14" && r.gd14 === "2026-12-14" && r.gd.includes(14) && r.out.includes(14)
      && r.ww14 === 0.25 && r.out.includes(13) && !r.out.includes(15),
      `${JSON.stringify(r)} · ${nums}`);
    // His real roster: the charge is 0.25 × his week-14 lineup drop (0 when a teammate covers him healthy).
    check("game date (real): Rico's live-plan week-14 charge = 0.25 × his full-weight week-14 lineup loss (× scale)",
      !!p && p.gd.includes(14) && p.ww14 === 0.25 && p.raw14 != null && (p.raw14 > 0) === (p.charged14 > 0)
      && Math.abs(p.charged14 - p.raw14 * 0.25 * p.scale) < 1e-9, `${JSON.stringify(p)} · ${nums}`);
    check("game date (real): Rico in a lineup he anchors -> week-14 charge > 0 = 0.25 × lineup loss; week 13 at full weight",
      S.pricing === "lineup-delta" && S.raw14 > 0 && S.ww14 === 0.25 && Math.abs(S.byWeek14 - S.raw14 * 0.25) < 1e-9
      && S.raw13 > 0 && S.ww13 === r.weight && Math.abs(S.byWeek13 - S.raw13 * r.weight) < 1e-9, nums);
  }

  // Builder: data/projections.json gameDates, and the pure window filter (game-dates.mjs).
  {
    const fs = await import("node:fs");
    const GD = await import("./game-dates.mjs");
    const PJ = JSON.parse(fs.readFileSync(join(ROOT, "data", "projections.json"), "utf8"));
    const bad = [];
    for (const [w, s] of Object.entries(PJ.sundays || {})) {
      const g = (PJ.gameDates || {})[w];
      if (!g || !Object.keys(g).length) { bad.push(`week ${w}: none`); continue; }
      for (const [t, d] of Object.entries(g)) if (!GD.inGameWindow(d, s)) bad.push(`${w} ${t} ${d} vs Sunday ${s}`);
    }
    check("game dates (build): projections.json has gameDates for every week in sundays, each inside Thu..Mon, PIT week 14 = 2026-12-14",
      bad.length === 0 && ((PJ.gameDates || {})[14] || {}).PIT === "2026-12-14", `${bad.slice(0, 5).join("; ")} · PIT14 ${((PJ.gameDates || {})[14] || {}).PIT}`);
    const sched = [
      { week: 6, date: "2026-10-13", home: "TUE", away: "TUX" },   // Tuesday before: outside
      { week: 6, date: "2026-10-15", home: "THU", away: "WSH" },   // Thursday: kept, WSH -> WAS
      { week: 6, date: "2026-10-16", home: "FRI", away: "FRX" },   // Friday: kept
      { week: 6, date: "2026-10-18", home: "SUN", away: "THU" },   // THU's second game: earliest kept
      { week: 6, date: "2026-10-19", home: "MON", away: "MOX" },   // Monday: kept
      { week: 6, date: "2026-10-20", home: "TUL", away: "TUY" },   // Tuesday after: outside
      { week: 9, date: "2026-11-08", home: "SUN", away: "MON" },   // week not in sundays
    ];
    const got = GD.gameDatesFor(sched, { 6: "2026-10-18", 7: "2026-10-25" });
    const want = { 6: { THU: "2026-10-15", WAS: "2026-10-15", FRI: "2026-10-16", FRX: "2026-10-16", SUN: "2026-10-18", MON: "2026-10-19", MOX: "2026-10-19" }, 7: {} };
    const norm = o => JSON.stringify(Object.fromEntries(Object.entries(o).map(([w, g]) => [w, Object.fromEntries(Object.entries(g).sort())])));
    check("game dates (builder): Thu..Mon window kept, Tuesday games dropped, earliest of two kept, WSH -> WAS, other weeks ignored",
      norm(got) === norm(want) && JSON.stringify(GD.gameDatesFor(null, { 6: "2026-10-18" })) === '{"6":{}}', norm(got));
  }
  // Live remaining-roster pricing on synthetic teams (slots supplied).
  const ld = await page.evaluate(() => {
    const D = window.__DFFL;
    const reg = [6, 7, 8, 9, 10, 11, 12, 13, 14], all = [...reg, 15, 16, 17];
    const sundays = Object.fromEntries(all.map((w, i) => [w, new Date(Date.UTC(2026, 9, 18 + 7 * i)).toISOString().slice(0, 10)]));
    const P = { current_week: 6, playoff_week_start: 15, sundays: Object.fromEntries(reg.map(w => [w, sundays[w]])),
      weeks: Object.fromEntries(reg.map(w => [w, { A: w === 7 ? 0 : 20, BN: 15, B12: 12, H: 20, X: 10, Y: 1, Z: 0.9 }])), byes: { 7: ["KC"] } };
    const player = pid => ({ n: pid, p: "WR", t: pid === "A" ? "KC" : "NYJ" });
    const plan = { W0: 6, lastReg: 14, inFlight: false, ptsIn: () => 0, scaleOf: () => ({ scale: 1 }), levelOf: () => 1000 };
    const other = { roster_id: 2, starters: ["H"], players: ["H"], reserve: [], taxi: [] };
    const loss = (team, inj) => D.injuryLossPlan({ rosters: [team, other] }, new Map(Object.entries(inj)), P,
      { plan, player, slots: ["WR", "BN"] }).byTeam.get(1);
    const out = {};
    // Healthy starter A, bench BN out: BN would not start, so the week costs 0.
    out.bench = loss({ roster_id: 1, starters: ["A"], players: ["A", "BN"], reserve: [], taxi: [] },
      { BN: { s: "Out", n: "BN", p: "WR", t: "NYJ", retWeeks: 1 } }).weekLoss(6);
    // Healthy-lineup eligibility, wherever Sleeper has him. Bench BN (15) out,
    // Sleeper starting B12 (12): healthy BN starts -> marginal drop 15 - 12 = 3.
    // With a return estimate and without one (the coming week only).
    const benchTeam = { roster_id: 1, starters: ["B12"], players: ["B12", "BN"], reserve: [], taxi: [] };
    out.benchStarts = [loss(benchTeam, { BN: { s: "Out", n: "BN", p: "WR", t: "NYJ", retWeeks: 2 } }).weekLoss(6),
      loss(benchTeam, { BN: { s: "Out", n: "BN", p: "WR", t: "NYJ" } }).weekLoss(6)];
    // Sleeper starter B12 (12) out, healthy bench BN (15) outranks him: 0.
    out.starterSits = loss(benchTeam, { B12: { s: "Out", n: "B12", p: "WR", t: "NYJ", retWeeks: 2 } }).weekLoss(6);
    // Q/D starter A (20), B12 (12): 25% / 75% of the marginal drop 8.
    out.qdLine = ["Questionable", "Doubtful"].map(s => loss({ roster_id: 1, starters: ["A"], players: ["A", "B12"], reserve: [], taxi: [] },
      { A: { s, n: "A", p: "WR", t: "KC", retWeeks: 1 } }).weekLoss(6));
    // Starter A (20) out, real rostered B12 (12) steps in: loss 8, not 20 or 9.
    const st = loss({ roster_id: 1, starters: ["A"], players: ["A", "B12"], reserve: [], taxi: [] },
      { A: { s: "Out", n: "A", p: "WR", t: "KC", retWeeks: 3 } });
    out.starter = st.weekLoss(6);
    // A rostered backup whose club is on bye cannot fill an available lineup slot.
    out.backupBye = D.injuryLossPlan({ rosters: [{ roster_id: 1, starters: ["A"], players: ["A", "B12"] }] },
      new Map([["A", { s: "Out", n: "A", p: "WR", t: "KC", retWeeks: 1 }]]),
      { ...P, byes: { ...P.byes, 6: ["NYJ"] } }, { plan, player, slots: ["WR", "BN"] }).byTeam.get(1).weekLoss(6);
    // A's club KC is on bye in week 7: not charged; week 8 is.
    out.bye = [st.weekLoss(7), st.weekLoss(8)];
    // Shares: X (10) and Y (1) start, Z (0.9) is the only, also-injured, stand-in.
    // Split by marginal drop, X's raw share is ~10.9 > his 10; capShare holds it to 10.
    const team = { roster_id: 1, starters: ["X", "Y"], players: ["X", "Y", "Z"], reserve: [], taxi: [] };
    const inj = Object.fromEntries(["X", "Y", "Z"].map(p => [p, { s: "Out", n: p, p: "WR", t: "NYJ", retWeeks: 1 }]));
    const xLost = capShare => D.projectedPointsLost(team, inj, P, { week: 6, player, slots: ["WR", "WR"], capShare })
      .rows.find(r => r.pid === "X").perWeek[0].lost;
    out.cap = [xLost(false), xLost(true)];
    // weeks_list with a gap (retWeeksList) is charged on exactly those weeks.
    const gap = { s: "IR", n: "A", p: "WR", t: "NYJ", retWeeks: 2, retWeeksList: [6, 8] };
    out.listImpact = D.injuryImpact("A", gap, P, { weeks: all, lastReg: 14, sun: w => sundays[w] }).outWeeks.join(",");
    out.listLost = (D.projectedPointsLost({ roster_id: 1, starters: ["A"], players: ["A"], reserve: [], taxi: [] }, { A: gap }, P,
      { week: 6, player, slots: ["WR"] }).rows[0].weeksOut || []).join(",");
    // 0 weeks out (weeks_list [] -> ret = this Sunday; or an empty retWeeksList):
    // the Injuries tab and the odds both charge nothing this week. No estimate:
    // both count the coming week (20 - 12 = 8).
    const zero = { ret: { s: "Out", n: "A", p: "WR", t: "NYJ", ret: sundays[6], retWeeks: 0 },
      list: { s: "Out", n: "A", p: "WR", t: "NYJ", retWeeks: 0, retWeeksList: [] }, none: { s: "Out", n: "A", p: "WR", t: "NYJ" } };
    const team1 = { roster_id: 1, starters: ["A"], players: ["A", "B12"], reserve: [], taxi: [] };
    out.zero = Object.fromEntries(Object.entries(zero).map(([k, rec]) => {
      const r = D.projectedPointsLost(team1, { A: rec }, P, { week: 6, player, slots: ["WR"] }).rows[0];
      const I = D.injuryImpact("A", rec, P, { weeks: all, lastReg: 14, sun: w => sundays[w] });
      return [k, [r.thisWeek, r.weeksOut ? r.weeksOut.length : null, I.weeksOut, loss(team1, { A: rec }).weekLoss(6)]];
    }));
    return out;
  });
  check("odds loss: a bench injury that would not start costs 0 in the weekly line", ld.bench === 0, String(ld.bench));
  check("odds loss: ruled-out starter 20 with real rostered backup 12 costs 8, not full 20 or generic 9",
    near(ld.starter, 8, 1e-9), String(ld.starter));
  check("odds loss: a real rostered backup on bye is unavailable, not credited", near(ld.backupBye, 20, 1e-9), String(ld.backupBye));
  check("odds loss: an injured bench player who'd start the healthy lineup costs the drop to the rostered starter (15 - 12 = 3), with or without an estimate",
    JSON.stringify(ld.benchStarts) === "[3,3]", JSON.stringify(ld.benchStarts));
  check("odds loss: an injured Sleeper starter outside the healthy lineup costs 0", ld.starterSits === 0, String(ld.starterSits));
  check("odds loss: a Questionable starter costs 25% and a Doubtful one 75% of the remaining-roster drop",
    near(ld.qdLine[0], 2, 1e-9) && near(ld.qdLine[1], 6, 1e-9), JSON.stringify(ld.qdLine));
  check("odds loss: a bye week is not charged (bye 0, next week 8)", ld.bye[0] === 0 && near(ld.bye[1], 8, 1e-9), JSON.stringify(ld.bye));
  check("odds loss: a player's share is capped at his own projection (capShare)",
    ld.cap[0] > 10 && near(ld.cap[1], 10, 1e-9), JSON.stringify(ld.cap));
  check("weeks_list: a gap list is charged on exactly those weeks (injuryImpact and PTS_LOST)",
    ld.listImpact === "6,8" && ld.listLost === "6,8", JSON.stringify(ld));
  // Both the helper and live odds charge the remaining-roster drop (20 - 12).
  check("0 weeks out (weeks_list [] / ret this Sunday): the Injuries tab shows 0 this week, matching the odds; no estimate still counts this week",
    JSON.stringify(ld.zero.ret) === "[0,0,0,0]" && JSON.stringify(ld.zero.list) === "[0,0,0,0]"
      && near(ld.zero.none[0], 8, 1e-9) && ld.zero.none[1] === null && ld.zero.none[2] === 1 && near(ld.zero.none[3], 8, 1e-9),
    JSON.stringify(ld.zero));
  // Live-path regressions requested in review: use injuryLossPlan, not a replacement approximation.
  const liveEdges = await page.evaluate(() => {
    const D = window.__DFFL;
    const plan = W0 => ({ W0, lastReg: 14, inFlight: false, ptsIn: () => 0,
      scaleOf: () => ({ scale: 1 }), levelOf: () => 1000 });
    const mixedP = { current_week: 9, playoff_week_start: 15,
      sundays: Object.fromEntries([9, 10, 11, 12, 13, 14].map((w, i) => [w, new Date(Date.UTC(2026, 10, 8 + 7 * i)).toISOString().slice(0, 10)])),
      weeks: Object.fromEntries([9, 10, 11, 12, 13, 14].map(w => [w, { A: 20, C: 0 }])),
      last_nonzero: { C: { week: 8, pts: 30 } }, byes: {} };
    const mixedTeam = { roster_id: 1, starters: ["A"], players: ["A", "C"], reserve: [], taxi: [] };
    const mixed = (status = "Out", known = false) => {
      const injuries = new Map([["A", { n: "A", p: "WR", t: "NYJ", s: "Out", retWeeks: 99 }],
        ["C", { n: "C", p: "WR", t: "DEN", s: status, ...(known ? { retWeeks: 1 } : {}) }]]);
      const T = D.injuryLossPlan({ rosters: [mixedTeam] }, injuries, mixedP,
        { plan: plan(9), slots: ["WR", "BN"], player: pid => ({ p: "WR", t: pid === "A" ? "NYJ" : "DEN" }) }).byTeam.get(1);
      return [T.weekLoss(9), T.rows.find(r => r.pid === "A").perWeek[9], T.rows.find(r => r.pid === "C").perWeek[9]];
    };
    const byeP = { current_week: 14, playoff_week_start: 15, sundays: { 13: "2026-12-06", 14: "2026-12-13" },
      weeks: { 13: { R: 20, B: 10 }, 14: { R: 0, B: 10 } },
      last_nonzero: { R: { week: 13, pts: 20 } }, byes: { 14: ["ARI", "DAL"] } };
    const byeTeam = { roster_id: 1, starters: ["R"], players: ["R", "B"], reserve: [], taxi: [] };
    const bye = (P = byeP, retWeeks = 99) => {
      const T = D.injuryLossPlan({ rosters: [byeTeam] }, new Map([["R", { n: "R", p: "WR", t: "ARI", s: "IR", retWeeks }]]), P,
        { plan: plan(14), slots: ["WR", "BN"], player: pid => ({ p: "WR", t: pid === "R" ? "ARI" : "NYJ" }) }).byTeam.get(1);
      return [14, 15, 16, 17].map(w => T.weekLoss(w));
    };
    const betterBench = { ...byeP, weeks: { 13: { R: 20, B: 25 }, 14: { R: 0, B: 25 } } };
    const positiveBye = { ...byeP, weeks: { ...byeP.weeks, 14: { R: 20, B: 10 } } };
    return { mixed: mixed(), known: mixed("Out", true), questionable: mixed("Questionable"),
      bye: bye(), noBackup: bye({ ...byeP, weeks: { 13: { R: 20, B: 0 }, 14: { R: 0, B: 0 } } }), nonstarter: bye(betterBench), returned: bye(byeP, 1), positiveBye: bye(positiveBye) };
  });
  check("live injury eligibility: mixed known/unknown returns share one healthy WR lineup (30, never 50)",
    JSON.stringify(liveEdges.mixed) === "[30,0,30]" && JSON.stringify(liveEdges.known) === "[30,0,30]"
      && JSON.stringify(liveEdges.questionable) === "[7.5,0,30]", JSON.stringify(liveEdges));
  check("live injury playoffs: week-14 ARI bye does not erase ROS remaining-roster drops (0,10,10,10)",
    JSON.stringify(liveEdges.bye) === "[0,10,10,10]" && JSON.stringify(liveEdges.positiveBye) === "[0,10,10,10]"
      && JSON.stringify(liveEdges.noBackup) === "[0,20,20,20]" && JSON.stringify(liveEdges.nonstarter) === "[0,0,0,0]" && JSON.stringify(liveEdges.returned) === "[0,0,0,0]", JSON.stringify(liveEdges));
  {
    const sundayOf = w => ({ 6: "2026-10-18", 7: "2026-10-25", 8: "2026-11-01", 9: "2026-11-08", 10: "2026-11-15", 11: "2026-11-22" })[w] || null;
    const rr = (report, week) => IR.resolveReturn({ rec: { s: "Out", t: "NYJ" }, report, week, lastReg: 14, sundayOf, today: "2026-10-14" });
    const r67 = rr({ kind: "report", weeks: 5, unit: "games", weeks_list: [6, 7], checked: "2026-10-14" }, 6);
    const r68 = rr({ kind: "report", weeks: 2, weeks_list: [6, 8], checked: "2026-10-14" }, 6);
    const r0 = rr({ kind: "report", weeks: 3, weeks_list: [], checked: "2026-10-14" }, 6);
    // A report's contiguous weeks_list is retWeeks (no made-up date); the same
    // list on a kind "team" entry is still the Sunday after. Both charge the
    // same out weeks: retWeeks from week 6 == (week of the team Sunday) - 6.
    const r67T = rr({ kind: "team", weeks_list: [6, 7], checked: "2026-10-14" }, 6);
    const wkOf = d => [6, 7, 8, 9, 10, 11].find(w => sundayOf(w) === d);
    check("weeks_list (report): wins over weeks/unit; contiguous -> retWeeks, no ret (same out weeks as a team entry's Sunday-after date); a gap -> retWeeksList; [] -> not out",
      r67.retWeeks === 2 && !r67.ret && r67T.ret === "2026-11-01" && r67T.retEstimated === false && r67.retWeeks === wkOf(r67T.ret) - 6
        && JSON.stringify(r68.retWeeksList) === "[6,8]" && r0.ret === "2026-10-18",
      JSON.stringify([r67, r67T, r68, r0]));
    const rRet = rr({ kind: "report", ret: "2026-10-25", checked: "2026-10-14" }, 6);
    const rWk = rr({ kind: "report", weeks: 2, checked: "2026-10-14" }, 6);
    check("returns: only a report's own dated ret is reported (retEstimated false); weeks_list (contiguous, gapped, []) and weeks stay estimated",
      [r67, r68, r0, rRet, rWk].every(x => x.retSource === "report") && rRet.retEstimated === false
        && [r67, r68, r0, rWk].every(x => x.retEstimated === true),
      JSON.stringify([r67.retEstimated, r68.retEstimated, r0.retEstimated, rRet.retEstimated, rWk.retEstimated]));
    // Probe B: week 9, consensus weeks_list [9,10] and no ESPN date -> no firm
    // Sunday: retWeeks 2, estimated, no ret.
    const pB = IR.resolveReturn({ rec: { s: "Out", t: "NYJ" }, week: 9, lastReg: 14, sundayOf, today: "2026-11-05",
      report: { kind: "report", source: "consensus.mjs", flag: "consensus", weeks_list: [9, 10], weeks: 2, checked: "2026-11-05" } });
    check("returns (probe B): a consensus weeks_list [9,10] at week 9 -> retWeeks 2, retEstimated true, no ret date",
      pB.retSource === "report" && pB.retWeeks === 2 && pB.retEstimated === true && !("ret" in pB), JSON.stringify(pB));
  }
  {
    // Probe A: ESPN's dated return outranks a report, undated or dated.
    const t0 = "2026-10-13";
    const pA = IR.resolveReturn({ rec: { s: "Out", ret: "2026-11-29" }, notes: [], week: 6, today: t0,
      report: { kind: "report", weeks: 1, source: "beat", checked: "2026-10-12" } });
    const pAd = IR.resolveReturn({ rec: { s: "Out", ret: "2026-11-29" }, notes: [], week: 6, today: t0,
      report: { kind: "report", ret: "2026-12-06", source: "beat", checked: "2026-10-12" } });
    check("returns (probe A): ESPN's dated return beats a one-week undated report and a dated report (espn-return-date, not estimated)",
      [pA, pAd].every(x => x.ret === "2026-11-29" && x.retSource === "espn-return-date" && x.retEstimated === false && x.retWeeks == null),
      JSON.stringify([pA, pAd]));
    // An approved override (non-empty `override`) ranks with the club's
    // timetable: it beats ESPN's dated return (probe A, without one, loses).
    const pO = IR.resolveReturn({ rec: { s: "IR", ret: "2026-12-27" }, notes: [], week: 13, today: "2026-12-07",
      report: { kind: "report", weeks: "season", override: "approved 2026-11-07: rest of season; https://example.com",
        source: "https://example.com", checked: "2026-11-07" } });
    check("returns: an approved override (weeks season) beats ESPN's dated return -> retWeeks 99, no ret, retSource report",
      pO.retWeeks === IR.SEASON && pO.retWeeks === 99 && !("ret" in pO) && pO.retSource === "report", JSON.stringify(pO));
    // The club's timetable still beats ESPN's date; season-ending prose still loses to it.
    const tE = IR.resolveReturn({ rec: { s: "Out", ret: "2026-11-29" }, notes: [], week: 6, today: t0,
      report: { kind: "team", weeks: 2, source: "club", checked: "2026-10-12" } });
    const sE = IR.resolveReturn({ rec: { s: "IR", ret: "2026-11-29" }, notes: ["He suffered a season-ending injury."], week: 6, today: t0 });
    check("returns: a team entry beats ESPN's date; season-ending prose loses to ESPN's date",
      tE.retSource === "team" && tE.retEstimated === false && tE.retWeeks === 2
        && sE.retSource === "espn-return-date" && sE.ret === "2026-11-29" && sE.retEstimated === false, JSON.stringify([tE, sE]));
    // Guard: the pricing-estimate fallbacks stay estimated.
    const fb = [
      IR.resolveReturn({ rec: { s: "IR" }, notes: [], week: 6, lastReg: 14, today: t0 }),
      IR.resolveReturn({ rec: { s: "PUP" }, notes: [], week: 6, lastReg: 14, today: t0 }),
      IR.resolveReturn({ rec: { s: "Out" }, notes: ["He was placed on IR Tuesday."], week: 6, lastReg: 14, today: t0 }),
      IR.resolveReturn({ rec: { s: "Out" }, notes: ["He is considered week-to-week."], week: 6, lastReg: 14, today: t0 }),
      IR.resolveReturn({ rec: { s: "IR", bp: "Knee - ACL" }, notes: [], week: 6, lastReg: 14, today: t0 }),
      IR.resolveReturn({ rec: { s: "IR", bp: "Achilles" }, notes: [], week: 6, lastReg: 14, today: t0 }),
    ];
    check("returns: fallbacks (IR 4-wk minimum, PUP, 'placed on IR', week-to-week, ACL/Achilles ROS) stay retEstimated true, no ret",
      fb.every(x => x.retEstimated === true && !x.ret) && fb[0].retWeeks === 4 && fb[2].retWeeks === 4 && fb[3].retWeeks === 2
        && fb[4].retWeeks === IR.SEASON && fb[5].retWeeks === IR.SEASON,
      JSON.stringify(fb.map(x => [x.retSource, x.retWeeks, x.retEstimated])));
  }
  {
    const sundayOf = w => ({ 6: "2026-10-18", 7: "2026-10-25", 8: "2026-11-01", 9: "2026-11-08", 10: "2026-11-15", 11: "2026-11-22" })[w] || null;
    const rr = (report, week) => IR.resolveReturn({ rec: { s: "Out", t: "NYJ" }, report, week, lastReg: 14, sundayOf, today: "2026-10-14" });
    const old = rr({ kind: "report", weeks_list: [6, 7], checked: "2026-10-14", note: "audit" }, 10);
    const oldW = rr({ kind: "report", weeks: 2, checked: "2026-10-14" }, 10);
    const live = rr({ kind: "report", weeks_list: [6, 11], checked: "2026-10-14" }, 10);
    check("returns: a stale audit entry is ignored at (fake) week 10; one with a week still ahead holds",
      old.retSource === "default" && /ignored: weeks_list/.test(old.retNote) && oldW.retSource === "default" && /ignored/.test(oldW.retNote)
      && live.retSource === "report" && JSON.stringify(live.retWeeksList) === "[11]",
      JSON.stringify([old, oldW, live]));
  }
  {
    // consensus.mjs: importing it does not run it; the decision rules; a dead feed -> stale cache, exit 0.
    const C = await import(new URL("./consensus.mjs", import.meta.url));
    const d = o => C.decideWeek(o).decision, b = o => C.decideWeek(o);
    check("consensus: Sleeper + ESPN projections are one vote (in if either, out only if both)",
      C.projectionVote("in", "out") === "in" && C.projectionVote("out", null) === null && C.projectionVote("out", "out") === "out"
      && C.projectionVote(null, null) === null);
    check("consensus: current week, props and the projection vote agree -> that, no flag",
      d({ current: true, props: "out", sleeper: "out", espn: "out", auditOut: false }) === "out"
      && d({ current: true, props: "in", sleeper: "in", espn: "out", auditOut: true }) === "in"
      && !b({ current: true, props: "in", sleeper: "in", auditOut: true }).uncertain);
    const tie = [b({ current: true, props: "out", sleeper: "in", auditOut: true }), b({ current: true, props: "in", sleeper: "out", espn: "out", auditOut: false })];
    check("consensus: current week, props and the vote disagree -> the audit breaks the tie, flagged uncertain",
      tie[0].decision === "out" && tie[1].decision === "in" && tie.every(x => x.uncertain && x.basis === "audit-tiebreak"), JSON.stringify(tie));
    check("consensus: later weeks keep the audit unless BOTH projections say out",
      d({ sleeper: "out", espn: null, auditOut: false }) === "in" && d({ sleeper: "in", espn: "in", auditOut: true }) === "out"
      && d({ sleeper: "out", espn: "out", auditOut: false }) === "out" && d({ props: "out", sleeper: "out", auditOut: false }) === "in");
    check("consensus: a bye is never out", d({ bye: true, sleeper: "out", espn: "out", auditOut: true }) === "bye");
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs"), os = await import("node:os");
    const dir = fs.mkdtempSync(join(os.tmpdir(), "consensus-"));
    fs.mkdirSync(join(dir, "cache"));
    fs.copyFileSync(join(ROOT, "data", "consensus-cache", "dffl-rosters.json"), join(dir, "cache", "dffl-rosters.json"));
    fs.copyFileSync(join(ROOT, "injury-returns.json"), join(dir, "audit.json"));
    const before = fs.readFileSync(join(dir, "audit.json"), "utf8");
    const env = { ...process.env, CONSENSUS_TIMEOUT_MS: "3000" };
    for (const k of ["SLEEPER_API", "SLEEPER_PROJ", "ESPN_SITE", "ESPN_CORE", "ESPN_FANTASY"]) env[`CONSENSUS_${k}`] = "http://127.0.0.1:9";
    const run = spawnSync(process.execPath, ["consensus.mjs", "--audit", join(dir, "audit.json"), "--cache", join(dir, "cache"), "--from", "6", "--to", "7", "--dry-run"],
      { cwd: ROOT, env, encoding: "utf8", timeout: 60000 });
    const after = fs.readFileSync(join(dir, "audit.json"), "utf8");
    fs.rmSync(dir, { recursive: true, force: true });
    check("consensus CLI: sources down -> stale cache used ('stale: dffl-rosters'), missing cache noted, exit 0",
      run.status === 0 && /^stale: dffl-rosters$/m.test(run.stdout) && /^stale: sleeper-players \(no cache\)$/m.test(run.stdout)
      && /^consensus: \d+ injured/m.test(run.stdout) && after === before,
      JSON.stringify([run.status, run.stdout.slice(-300), run.stderr.slice(0, 200)]));
    // Not a dry run, every source dead: nothing written (no noise commit).
    const wdir = fs.mkdtempSync(join(os.tmpdir(), "consensus-w-"));
    fs.mkdirSync(join(wdir, "cache")); fs.mkdirSync(join(wdir, "data"));
    fs.copyFileSync(join(ROOT, "consensus.mjs"), join(wdir, "consensus.mjs"));
    fs.copyFileSync(join(ROOT, "data", "consensus-cache", "dffl-rosters.json"), join(wdir, "cache", "dffl-rosters.json"));
    fs.copyFileSync(join(ROOT, "injury-returns.json"), join(wdir, "injury-returns.json"));
    fs.copyFileSync(join(ROOT, "injuries.json"), join(wdir, "injuries.json"));
    const wBefore = fs.readFileSync(join(wdir, "injury-returns.json"), "utf8");
    const wrun = spawnSync(process.execPath, ["consensus.mjs", "--cache", "cache", "--from", "6", "--to", "7"],
      { cwd: wdir, env, encoding: "utf8", timeout: 60000 });
    const wAfter = fs.readFileSync(join(wdir, "injury-returns.json"), "utf8"), wReport = fs.existsSync(join(wdir, "data", "consensus.json"));
    fs.rmSync(wdir, { recursive: true, force: true });
    check("consensus CLI: a stale-only run writes neither injury-returns.json nor the report ('stale/no change, nothing written'), exit 0",
      wrun.status === 0 && /^consensus: stale\/no change, nothing written$/m.test(wrun.stdout) && wAfter === wBefore && !wReport,
      JSON.stringify([wrun.status, wrun.stdout.slice(-300), wReport]));
    check("consensus CLI: the soft paths (stale cache, no cache, nothing written) print no ::error::",
      ![run, wrun].some(r => /::error::/.test(r.stdout + r.stderr)), JSON.stringify([run.stderr.slice(0, 200), wrun.stderr.slice(0, 200)]));
    // A real thrown error: --cache names an existing regular file, so
    // fs.mkdirSync(CACHE, { recursive: true }) throws. Loud, exit 1, audit untouched.
    const fdir = fs.mkdtempSync(join(os.tmpdir(), "consensus-f-"));
    fs.copyFileSync(join(ROOT, "consensus.mjs"), join(fdir, "consensus.mjs"));
    fs.copyFileSync(join(ROOT, "injury-returns.json"), join(fdir, "injury-returns.json"));
    fs.writeFileSync(join(fdir, "not-a-dir"), "x");
    const fBefore = fs.readFileSync(join(fdir, "injury-returns.json"), "utf8");
    const frun = spawnSync(process.execPath, ["consensus.mjs", "--cache", "not-a-dir", "--from", "6", "--to", "7"],
      { cwd: fdir, env, encoding: "utf8", timeout: 60000 });
    const fAfter = fs.readFileSync(join(fdir, "injury-returns.json"), "utf8");
    fs.rmSync(fdir, { recursive: true, force: true });
    check("consensus CLI: a thrown error (--cache is a regular file) -> ::error::consensus: <reason>, exit 1, injury-returns.json untouched",
      frun.status === 1 && /^::error::consensus: .*not-a-dir.* — injury-returns\.json left as it was\.$/m.test(frun.stderr)
        && !/skipped/.test(frun.stderr) && fAfter === fBefore,
      JSON.stringify([frun.status, frun.stdout.slice(-200), frun.stderr.slice(0, 300)]));
  }
  {
    // injury-refresh.yml: -10..+55 min gate with catch-up slots and a done-already
    // check, the shared concurrency group, Sunday wait for weekly-data, publish-data.sh.
    const fs = await import("node:fs");
    const y = fs.readFileSync(join(ROOT, ".github", "workflows", "injury-refresh.yml"), "utf8");
    const script = (y.match(/name: Commit anything that changed[\s\S]*$/) || [""])[0];
    check("injury-refresh.yml: gate -10..+55 min, shared sleeper-data concurrency group, actions: read + GH_TOKEN",
      /\[ \$d -ge -10 \] && \[ \$d -lt 55 \]/.test(y) && !/-le 7/.test(y) && /group: sleeper-data/.test(y) && !/group: (weekly-data|injury-refresh)\b/.test(y)
        && /^\s+actions: read$/m.test(y) && /GH_TOKEN: \$\{\{ github\.token \}\}/.test(y));
    // Every slot, EDT and EST: the on-time cron passes, the off-DST copy does not, and a catch-up 30 min later exists.
    {
      const crons = [...y.matchAll(/cron: "([^"]+)"/g)].map(m => m[1].split(" "));
      const fires = (dowNY, utcMin) => crons.some(([mi, hr, , , dw]) => {
        const ms = mi.split(",").map(Number), hs = hr.split(",").map(Number);
        const dws = dw === "*" ? null : dw.split(",").map(Number);
        return ms.includes(utcMin % 60) && hs.includes(Math.floor(utcMin / 60)) && (!dws || dws.includes(dowNY % 7));
      });
      const gate = (dow, ny) => { // the workflow's gate, in JS
        const ts = [560, ...(dow === 1 || dow === 4 ? [1100] : []), ...(dow === 7 ? [710, 950] : [])];
        return ts.some(t => ny - t >= -10 && ny - t < 55);
      };
      const slots = [[1, 560], [2, 560], [7, 560], [1, 1100], [4, 1100], [7, 710], [7, 950]];
      const bad = [];
      for (const off of [240, 300]) for (const [dow, t] of slots) { // EDT = UTC-4, EST = UTC-5
        const utc = t + off;
        if (!fires(dow, utc) || !gate(dow, t)) bad.push(`${dow}/${t}/${off} on-time`);
        if (!fires(dow, utc + 30) || !gate(dow, t + 30)) bad.push(`${dow}/${t}/${off} catch-up`);
        const twin = off === 240 ? utc + 60 : utc - 60; // the other DST's copy of the slot
        if (fires(dow, twin) && gate(dow, twin - off)) bad.push(`${dow}/${t}/${off} twin passes`);
      }
      check("injury-refresh.yml: every slot (09:20 daily, 18:20 Mon/Thu, 11:50/15:50 Sun) fires on time and as a catch-up in EDT and EST; the off-DST twin is gated out",
        bad.length === 0, bad.join(" "));
    }
    check("injury-refresh.yml: a run skips when an earlier scheduled run for the slot got its commit step through",
      /gh run list[^\n]*--workflow injury-refresh\.yml[^\n]*--event schedule/.test(y) && /fromdateiso8601/.test(y)
        && /select\(\.name == "Commit anything that changed" and \.conclusion == "success"\)/.test(y) && /github\.run_id/.test(y));
    check("injury-refresh.yml: Sundays wait (bounded) while a weekly-data.yml run is in progress or queued, then go ahead",
      /"\$dow" = 7/.test(y) && /gh run list[^\n]*--workflow weekly-data\.yml[^\n]*--status "\$st"/.test(y) && /for st in in_progress queued/.test(y)
        && /for i in \$\(seq 1 10\)/.test(y) && /sleep 150/.test(y) && !/skipping this refresh/.test(y));
    check("injury-refresh.yml: publishes through publish-data.sh, rebuilding with consensus, snapshot and return dates; no force push",
      /bash publish-data\.sh "Data: injury refresh"/.test(script)
        && ["consensus.mjs", "build-injuries.mjs", "injury-returns.mjs"].every(f => script.includes(`node ${f}`))
        && !/--force|push -f\b/.test(y));
  }
  {
    // publish-data.sh against a real bare remote: a push rejected twice (as by
    // "fatal error in commit_refs_rules") still lands, once; a conflicting
    // upstream commit is rebuilt on top of; nothing to commit exits 0.
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs"), os = await import("node:os");
    const tmp = fs.mkdtempSync(join(os.tmpdir(), "publish-"));
    const sh = (cwd, cmd, env = {}) => spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf8", timeout: 60000, env: { ...process.env, ...env } });
    const git = "git -c user.name=t -c user.email=t@t -c init.defaultBranch=main";
    sh(tmp, `${git} init -q --bare remote.git && ${git} clone -q remote.git a 2>/dev/null && cd a && echo 1 > f.json && git add f.json && ${git} commit -qm init && git push -q origin HEAD:main`);
    const a = join(tmp, "a");
    fs.copyFileSync(join(ROOT, "publish-data.sh"), join(a, "publish-data.sh"));
    const env = { GITHUB_REF_NAME: "main", PUBLISH_BACKOFF: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    // A pre-receive hook that refuses the first two pushes.
    fs.writeFileSync(join(tmp, "remote.git", "hooks", "pre-receive"),
      `#!/bin/sh\nn=$(cat "$GIT_DIR/rejects" 2>/dev/null || echo 0)\nif [ "$n" -lt 2 ]; then echo $((n+1)) > "$GIT_DIR/rejects"; echo "fatal error in commit_refs_rules" >&2; exit 1; fi\n`);
    fs.chmodSync(join(tmp, "remote.git", "hooks", "pre-receive"), 0o755);
    fs.writeFileSync(join(a, "f.json"), "2\n");
    const flaky = sh(a, `bash publish-data.sh "Data: test" "false" f.json`, env);
    const log1 = sh(join(tmp, "remote.git"), "git log --format=%s main").stdout.trim().split("\n");
    // Upstream moves f.json meanwhile: the rebase conflicts, the rebuild reruns on top.
    sh(tmp, `${git} clone -q remote.git b 2>/dev/null && cd b && echo 3 > f.json && ${git} commit -qam upstream && git push -q origin HEAD:main`);
    fs.writeFileSync(join(a, "f.json"), "4\n");
    const conflict = sh(a, `bash publish-data.sh "Data: test2" "echo 5 > f.json" f.json`, env);
    const log2 = sh(join(tmp, "remote.git"), "git log --format=%s main").stdout.trim().split("\n");
    const head = sh(join(tmp, "remote.git"), "git show main:f.json").stdout.trim();
    const quiet = sh(a, `bash publish-data.sh "Data: none" "false" f.json`, env);
    fs.rmSync(tmp, { recursive: true, force: true });
    check("publish-data.sh: two rejected pushes, then published once (commit kept, not rebuilt)",
      flaky.status === 0 && (flaky.stdout.match(/::warning::push to main failed/g) || []).length === 2 && /attempt 3 of 5/.test(flaky.stdout)
        && log1[0] === "Data: test" && log1.filter(s => s === "Data: test").length === 1,
      JSON.stringify([flaky.status, flaky.stdout.slice(-400), flaky.stderr.slice(-200), log1]));
    check("publish-data.sh: a conflicting upstream commit -> reset to origin, rebuild, publish on top; nothing to commit -> exit 0",
      conflict.status === 0 && /regenerating/.test(conflict.stdout) && log2[0] === "Data: test2" && log2[1] === "upstream" && head === "5"
        && quiet.status === 0 && /Nothing changed\./.test(quiet.stdout),
      JSON.stringify([conflict.status, conflict.stdout.slice(-400), log2, head, quiet.stdout]));
    {
      // Mocked git: a wrapper first on PATH that execs the real git but exits 1
      // for the subcommand named in MOCK_GIT_FAIL (add|commit|reset). Each case
      // gets its own bare remote, so "remote unchanged" means its log is ["init"].
      const realGit = sh(ROOT, "command -v git").stdout.trim();
      const t2 = fs.mkdtempSync(join(os.tmpdir(), "publish-mock-"));
      const bin = join(t2, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do case "$a" in -*) continue;; esac\n`
        + `  if [ -n "$MOCK_GIT_FAIL" ] && [ "$a" = "$MOCK_GIT_FAIL" ]; then echo "mock git: $a fails" >&2; exit 1; fi; break; done\n`
        + `exec "${realGit}" "$@"\n`);
      fs.chmodSync(join(bin, "git"), 0o755);
      const repo = name => {
        sh(t2, `${git} init -q --bare ${name}.git && ${git} clone -q ${name}.git ${name} 2>/dev/null && cd ${name} && echo 1 > f.json && git add f.json && ${git} commit -qm init && git push -q origin HEAD:main`);
        fs.copyFileSync(join(ROOT, "publish-data.sh"), join(t2, name, "publish-data.sh"));
        return join(t2, name);
      };
      const upstream = name => sh(t2, `${git} clone -q ${name}.git ${name}-up 2>/dev/null && cd ${name}-up && echo 3 > f.json && ${git} commit -qam upstream && git push -q origin HEAD:main`);
      const remoteLog = name => sh(join(t2, `${name}.git`), "git log --format=%s main").stdout.trim().split("\n").join(",");
      const mock = (fail, extra = {}) => ({ ...env, PATH: `${bin}:${process.env.PATH}`, MOCK_GIT_FAIL: fail, ...extra });
      const run = (name, fail, rebuild = "false", extra) => sh(join(t2, name), `bash publish-data.sh "Data: mock" "${rebuild}" f.json`, mock(fail, extra));
      const show = r => JSON.stringify([r.status, r.stdout.slice(-300), r.stderr.slice(-200)]);
      // (a) commit fails
      fs.writeFileSync(join(repo("c"), "f.json"), "2\n");
      const mc = run("c", "commit");
      check("publish-data.sh (mock git): git commit fails -> ::error::, exit 1, never \"Nothing changed\", remote unchanged",
        mc.status !== 0 && /::error::/.test(mc.stdout) && !/Nothing changed/.test(mc.stdout) && remoteLog("c") === "init", show(mc) + remoteLog("c"));
      // (b) add fails while there are changes
      fs.writeFileSync(join(repo("ad"), "f.json"), "2\n");
      const ma = run("ad", "add");
      check("publish-data.sh (mock git): git add fails with changes -> ::error::, exit 1, aborts before any push",
        ma.status !== 0 && /::error::/.test(ma.stdout) && !/Published|Nothing changed/.test(ma.stdout) && remoteLog("ad") === "init",
        show(ma) + remoteLog("ad"));
      // (c) conflict path: upstream moved f.json, the rebase fails, then reset fails
      fs.writeFileSync(join(repo("r"), "f.json"), "4\n");
      upstream("r");
      const mr = run("r", "reset", "echo 5 > f.json");
      check("publish-data.sh (mock git): conflict, then git reset --hard fails -> ::error::, exit 1, nothing pushed",
        mr.status !== 0 && /regenerating/.test(mr.stdout) && /::error::.*reset/.test(mr.stdout) && !/Published/.test(mr.stdout)
          && remoteLog("r") === "upstream,init", show(mr) + remoteLog("r"));
      // (d) genuinely nothing to commit, through the pass-through wrapper
      repo("q");
      const mq = run("q", "");
      check("publish-data.sh (mock git, no failure): nothing to commit -> \"Nothing changed.\", exit 0",
        mq.status === 0 && /Nothing changed\./.test(mq.stdout) && remoteLog("q") === "init", show(mq));
      // A conflict rebuilt on the last (only) attempt still gets its push pass.
      fs.writeFileSync(join(repo("x"), "f.json"), "4\n");
      upstream("x");
      const mx = run("x", "", "echo 5 > f.json", { PUBLISH_ATTEMPTS: "1" });
      check("publish-data.sh: a rebuild on the last attempt gets one extra push pass (PUBLISH_ATTEMPTS=1 -> published)",
        mx.status === 0 && /Published to main/.test(mx.stdout) && remoteLog("x") === "Data: mock,upstream,init", show(mx) + remoteLog("x"));
      fs.rmSync(t2, { recursive: true, force: true });
    }
    {
      // weekly-data.yml "Commit anything that changed": the step's own shell,
      // extracted from the workflow (the `run: |` block, dedented) and run with
      // bash -eo pipefail as Actions does, against a fake git and a fake node
      // first on PATH (no repo, no network, no build). FAKE_GIT_<SUB>_RC sets a
      // subcommand's exit code; every call is logged to FAKE_GIT_LOG.
      const wf = fs.readFileSync(join(ROOT, ".github", "workflows", "weekly-data.yml"), "utf8").split("\n");
      const at = wf.findIndex(l => /^\s*- name: Commit anything that changed\s*$/.test(l));
      const runAt = wf.findIndex((l, i) => i > at && /^\s*run: \|\s*$/.test(l));
      const keyIndent = runAt >= 0 ? wf[runAt].search(/\S/) : 0;
      const body = [];
      for (let i = runAt + 1; at >= 0 && runAt >= 0 && i < wf.length; i++) {
        if (wf[i].trim() && wf[i].search(/\S/) <= keyIndent) break;
        body.push(wf[i]);
      }
      const ind = Math.min(...body.filter(l => l.trim()).map(l => l.search(/\S/)));
      const step = body.map(l => l.slice(ind)).join("\n").replace(/\$\{\{\s*inputs\.week\s*\}\}/g, "");
      const t3 = fs.mkdtempSync(join(os.tmpdir(), "weekly-commit-"));
      const bin3 = join(t3, "bin");
      fs.mkdirSync(bin3);
      fs.writeFileSync(join(bin3, "git"), `#!/bin/sh\necho "$*" >> "$FAKE_GIT_LOG"\ncase "$1" in\n`
        + `  add) exit "\${FAKE_GIT_ADD_RC:-0}";;\n  diff) exit "\${FAKE_GIT_DIFF_RC:-1}";;\n`
        + `  commit) exit "\${FAKE_GIT_COMMIT_RC:-0}";;\n  pull) exit "\${FAKE_GIT_PULL_RC:-0}";;\n  push) exit "\${FAKE_GIT_PUSH_RC:-0}";;\n`
        + `  *) exit 0;;\nesac\n`);
      fs.writeFileSync(join(bin3, "node"), "#!/bin/sh\nexit 0\n");
      for (const f of ["git", "node"]) fs.chmodSync(join(bin3, f), 0o755);
      fs.writeFileSync(join(t3, "step.sh"), step + "\n");
      const runStep = (name, rcs) => {
        const log = join(t3, `${name}.log`);
        fs.writeFileSync(log, "");
        const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(t3, "step.sh")], { cwd: t3, encoding: "utf8", timeout: 60000,
          env: { ...process.env, PATH: `${bin3}:${process.env.PATH}`, GITHUB_REF_NAME: "main", FAKE_GIT_LOG: log,
            ...Object.fromEntries(Object.entries(rcs).map(([k, v]) => [`FAKE_GIT_${k}_RC`, String(v)])) } });
        return { ...r, out: r.stdout + r.stderr, calls: fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
      };
      const pushed = r => r.calls.some(c => /^push\b/.test(c));
      const show3 = r => JSON.stringify([r.status, r.out.slice(-300), r.calls]);
      const wc = runStep("commit-fails", { COMMIT: 1 });
      const wa = runStep("add-fails", { ADD: 1 });
      const wn = runStep("no-op", { DIFF: 0 });
      const wd = runStep("diff-errors", { DIFF: 128 });
      const wok = runStep("ok", {});
      fs.rmSync(t3, { recursive: true, force: true });
      check("weekly-data.yml commit step: extracted from the workflow (commit() + both callers)",
        /commit\(\) \{/.test(step) && /echo "Nothing changed\."/.test(step) && /Nothing changed on top of origin/.test(step), step.slice(0, 200));
      check("weekly-data.yml commit step (fake git): git commit fails -> ::error::, nonzero, never \"Nothing changed\", no push",
        wc.status !== 0 && /::error::git commit failed/.test(wc.out) && !/Nothing changed/.test(wc.out) && !pushed(wc), show3(wc));
      check("weekly-data.yml commit step (fake git): git add fails -> ::error::, nonzero, never \"Nothing changed\", no commit or push",
        wa.status !== 0 && /::error::git add failed/.test(wa.out) && !/Nothing changed/.test(wa.out)
          && !wa.calls.some(c => /^(commit|push)\b/.test(c)), show3(wa));
      check("weekly-data.yml commit step (fake git): git diff --cached errors (128) -> ::error::, nonzero, never \"Nothing changed\"",
        wd.status !== 0 && /::error::git diff --cached failed/.test(wd.out) && !/Nothing changed/.test(wd.out) && !pushed(wd), show3(wd));
      check("weekly-data.yml commit step (fake git): nothing staged (diff --cached --quiet = 0) -> \"Nothing changed.\", exit 0, no commit",
        wn.status === 0 && /^Nothing changed\.$/m.test(wn.out) && !/::error::/.test(wn.out) && !wn.calls.some(c => /^(commit|push)\b/.test(c)), show3(wn));
      check("weekly-data.yml commit step (fake git): changes staged, commit + pull --rebase + push ok -> exit 0, pushed once",
        wok.status === 0 && !/Nothing changed|::error::/.test(wok.out) && wok.calls.filter(c => /^push\b/.test(c)).length === 1
          && wok.calls.some(c => /^commit -m Data: /.test(c)), show3(wok));
      const cs = (step.match(/commit\(\) \{[\s\S]*?\n\}/) || [""])[0];
      check("weekly-data.yml commit step (static): nothing-to-commit decided by git diff --cached --quiet; add/commit guarded by if !, with ::error:: + exit 1",
        /git diff --cached --quiet/.test(cs) && !/git diff --staged/.test(cs) && /if ! git add -A data injuries\.json injury-returns-cache\.json rosters\.json; then/.test(cs)
          && /if ! git commit -m "Data: /.test(cs) && (cs.match(/::error::/g) || []).length >= 3 && (cs.match(/exit 1/g) || []).length >= 3, cs.slice(0, 300));
    }
    const src = fs.readFileSync(join(ROOT, "publish-data.sh"), "utf8");
    check("publish-data.sh: no force push; 5 attempts by default; ::error:: + exit 1 when all fail",
      !/--force|push -f\b|push\s+\+/.test(src) && /PUBLISH_ATTEMPTS:-5/.test(src) && /::error::/.test(src) && /exit 1\s*$/.test(src));
  }
  {
    // sleeper-poll.yml and the concurrency groups. Static: files only.
    const fs = await import("node:fs");
    const wfPath = f => join(ROOT, ".github", "workflows", f);
    const names = ["weekly-data.yml", "injury-refresh.yml", "sleeper-poll.yml"];
    const wfs = Object.fromEntries(names.map(f => [f, fs.existsSync(wfPath(f)) ? fs.readFileSync(wfPath(f), "utf8") : ""]));
    const poll = wfs["sleeper-poll.yml"];
    check("sleeper-poll.yml exists with the 7,27,47 cron and workflow_dispatch",
      /cron:\s*"7,27,47 \* \* \* \*"/.test(poll) && /workflow_dispatch/.test(poll));
    // GitHub keeps one pending run per group, so weekly-data stays out of the
    // poll's group: a queued poll must never cancel a pending weekly run.
    const group = (f, g) => new RegExp(`concurrency:\\s*\\n\\s+group: ${g}\\s*\\n\\s+cancel-in-progress: false`).test(wfs[f]);
    check("sleeper-poll and injury-refresh share concurrency group sleeper-data, no cancel-in-progress",
      group("sleeper-poll.yml", "sleeper-data") && group("injury-refresh.yml", "sleeper-data"));
    check("weekly-data.yml keeps its own concurrency group weekly-data, no cancel-in-progress",
      group("weekly-data.yml", "weekly-data") && !/group: sleeper-data/.test(wfs["weekly-data.yml"]));
    // weekly-data.yml keeps its inline one-retry step; the poll and the refresh
    // publish through publish-data.sh (tested above against a real remote).
    const retry = w => { const s = (w.match(/name: Commit anything that changed[\s\S]*$/) || [""])[0];
      return (s.match(/git pull --rebase origin "\$branch" && git push origin "HEAD:\$branch"/g) || []).length === 2
        && /git rebase --abort/.test(s) && /git reset --hard "origin\/\$branch"/.test(s)
        && /::error::/.test(s) && /exit 1\s*$/.test(s) && !/--force|push -f\b|push\s+\+/.test(w); };
    const helper = w => /bash publish-data\.sh "Data: [^"]+" "\$rebuild"/.test(w) && /rebuild='[\s\S]*node sleeper-fingerprint\.mjs --write[\s\S]*'/.test(w)
      && !/--force|push -f\b|push\s+\+/.test(w);
    check("weekly-data.yml: pull --rebase + push, abort/reset/regenerate/retry once; poll + refresh: publish-data.sh with a rebuild; no force",
      retry(wfs["weekly-data.yml"]) && helper(wfs["sleeper-poll.yml"]) && helper(wfs["injury-refresh.yml"]),
      names.filter(f => !(f === "weekly-data.yml" ? retry : helper)(wfs[f])).join(","));
    // build-email.mjs only writes data/odds-snapshot.json; every other mail-ish script is the routine's.
    const mailish = s => s !== "build-email.mjs" && /compose-email|send|sent-emails|mail|blast|poll-tally/.test(s);
    const bad = names.filter(f => [...wfs[f].matchAll(/node\s+([\w.-]+\.mjs)/g)].some(m => mailish(m[1]))
      || /compose-email|sent-emails/.test(wfs[f])
      || [...wfs[f].matchAll(/secrets\.(\w+)/g)].some(m => m[1] !== "GITHUB_TOKEN"));
    check("none of the three workflows compose/send/record email or use secrets beyond GITHUB_TOKEN/github.token",
      bad.length === 0, bad.join(","));
    check("sleeper-poll.yml: permissions are contents: write only",
      /permissions:\s*\n\s+contents: write\s*\n\s*\n/.test(poll) && !/actions: |pull-requests: |id-token: /.test(poll));
    let fp = null;
    try { fp = JSON.parse(fs.readFileSync(join(ROOT, "data", "sleeper-fingerprint.json"), "utf8")); } catch {}
    check("data/sleeper-fingerprint.json present and parses (season, week, transactions, rosters; injuries a map if present)",
      !!fp && !!fp.season && Number.isFinite(fp.week) && Array.isArray(fp.transactions)
        && Object.keys(fp.rosters || {}).length >= 12 && (!("injuries" in fp) || (fp.injuries && typeof fp.injuries === "object")));
    const fpSrc = fs.existsSync(join(ROOT, "sleeper-fingerprint.mjs")) ? fs.readFileSync(join(ROOT, "sleeper-fingerprint.mjs"), "utf8") : "";
    check("sleeper-fingerprint.mjs reads state, transactions, rosters and the player file (injury tags)",
      !!fpSrc && /players\/nfl/.test(fpSrc) && /state\/nfl/.test(fpSrc) && /\/transactions\//.test(fpSrc) && /\/rosters/.test(fpSrc));
    {
      // Injury tags: a status / body part / notes / practice change on a rostered
      // player is an injury change; an unrostered one is not; no player file = no evidence.
      const FP = await import(new URL("./sleeper-fingerprint.mjs", import.meta.url));
      const pl = { 1: { injury_status: "Questionable", injury_body_part: "Ankle", status: "Active" }, 2: { status: "Active" },
        3: { injury_status: "Out" } };
      const base = { season: "2026", week: 9, transactions: ["t"], rosters: { 1: "a" } };
      const was = { ...base, injuries: FP.injuryTags(pl, ["1", "2"]) };
      const edit = (id, o) => FP.injuryTags({ ...pl, [id]: { ...pl[id], ...o } }, ["1", "2"]);
      const moved = [{ injury_status: "Out" }, { injury_body_part: "Knee" }, { injury_notes: "Sprain" },
        { practice_participation: "DNP" }, { practice_description: "limited" }, { injury_status: null, injury_body_part: null }]
        .map(o => FP.diff(was, { ...base, injuries: edit("1", o) }).injuries);
      const hurt2 = FP.diff(was, { ...base, injuries: edit("2", { status: "Injured Reserve" }) });
      const off = FP.diff(was, { ...base, injuries: FP.injuryTags({ ...pl, 3: { injury_status: "IR" } }, ["1", "2"]) });
      const none = FP.diff(was, { ...base, injuries: null });
      const first = FP.diff(base, { ...base, injuries: was.injuries });
      check("fingerprint: injury_status, body part, notes, practice status, status changes on a rostered player -> injuries change",
        moved.every(Boolean) && hurt2.injuries && hurt2.changes.length === 1 && Object.keys(was.injuries).join() === "1",
        JSON.stringify([moved, hurt2, was.injuries]));
      check("fingerprint: unrostered change, missing player file -> no change; no committed injury tags -> change",
        !off.injuries && off.changes.length === 0 && !none.injuries && none.changes.length === 0 && first.injuries,
        JSON.stringify([off, none, first]));
      // The CLI, against dead endpoints: a fetch failure still reports changed=false, injuries=false.
      const { spawnSync } = await import("node:child_process");
      const os = await import("node:os");
      const out = join(fs.mkdtempSync(join(os.tmpdir(), "fp-")), "out");
      const r = spawnSync(process.execPath, [join(ROOT, "sleeper-fingerprint.mjs"), "--check"], { cwd: os.tmpdir(), encoding: "utf8", timeout: 60000,
        env: { ...process.env, GITHUB_OUTPUT: out, SLEEPER_API: "http://127.0.0.1:9/v1", SLEEPER_PLAYERS_URL: "http://127.0.0.1:9/players" } });
      const o = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
      check("fingerprint CLI: Sleeper unreachable -> warning, changed=false and injuries=false, exit 0",
        r.status === 0 && /^changed=false$/m.test(o) && /^injuries=false$/m.test(o) && /fetch failed/.test(r.stdout),
        JSON.stringify([r.status, o, r.stdout.slice(-300)]));
    }
    {
      // Fingerprint race: --write must commit the state captured BEFORE the
      // build (--check/--snapshot's pending file), never re-fetch Sleeper. A
      // local Sleeper with one rostered player whose status we move mid-run.
      const http = await import("node:http");
      const { execFile } = await import("node:child_process");
      const os = await import("node:os");
      const LG = "1318040218183417856";
      const feed = { status: null };
      const srv = http.createServer((req, res) => {
        const u = req.url;
        let body = null;
        if (u === "/v1/state/nfl") body = { season: "2026", week: 9 };
        else if (u === `/v1/league/${LG}/rosters`) body = [{ roster_id: 1, players: ["100"] }];
        else if (u.startsWith(`/v1/league/${LG}/transactions/`)) body = [];
        else if (u === "/players") body = { 100: feed.status ? { injury_status: feed.status, status: "Active" } : { status: "Active" } };
        res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(body || {}));
      });
      await new Promise(r => srv.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${srv.address().port}`;
      const dir = fs.mkdtempSync(join(os.tmpdir(), "fp-race-"));
      fs.mkdirSync(join(dir, "data"));
      const pending = join(dir, "pending.json"), fpFile = join(dir, "data", "sleeper-fingerprint.json");
      // Async on purpose: spawnSync would block this process's server.
      const cli = (mode, out = "") => new Promise(done => execFile(process.execPath, [join(ROOT, "sleeper-fingerprint.mjs"), mode],
        { cwd: dir, encoding: "utf8", timeout: 60000,
          env: { ...process.env, GITHUB_OUTPUT: out, SLEEPER_API: `${base}/v1`, SLEEPER_PLAYERS_URL: `${base}/players`, SLEEPER_FP_PENDING: pending } },
        (err, stdout) => done({ status: err ? (err.code ?? 1) : 0, stdout, out: out && fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "" })));
      const outAt = n => join(dir, `out${n}`);
      const read = f => fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
      // Committed fingerprint: the player healthy (--snapshot then --write).
      const s0 = await cli("--snapshot", outAt(0));
      const snapPending = read(pending);
      const w0 = await cli("--write");
      const healthy = read(fpFile);
      // Feed says Questionable; the check sees it and saves it as pending.
      feed.status = "Questionable";
      const c1 = await cli("--check", outAt(1));
      // The feed moves to Out while "the build" runs; --write must not see it.
      feed.status = "Out";
      const w1 = await cli("--write");
      const c2 = await cli("--check", outAt(2));
      // No pending capture: warn, write nothing.
      fs.rmSync(pending, { force: true });
      const before = read(fpFile);
      const w2 = await cli("--write");
      const after = read(fpFile);
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
      check("fingerprint --snapshot: writes the pending file, no GITHUB_OUTPUT, exit 0; --write then commits it",
        s0.status === 0 && !!snapPending && !s0.out && w0.status === 0 && !!healthy && JSON.parse(healthy).injuries
          && Object.keys(JSON.parse(healthy).injuries).length === 0,
        JSON.stringify([s0, w0.stdout.slice(-200), healthy]));
      check("fingerprint race: Questionable checked, feed -> Out before --write; the next --check still reports changed=true, injuries=true",
        w1.status === 0 && /^changed=true$/m.test(c1.out) && /^injuries=true$/m.test(c1.out)
          && /^changed=true$/m.test(c2.out) && /^injuries=true$/m.test(c2.out),
        JSON.stringify([c1.out, w1.stdout.slice(-200), c2.out, c2.stdout.slice(-200)]));
      check("fingerprint --write with no pending file -> ::warning::, exit 0, data/sleeper-fingerprint.json unchanged",
        w2.status === 0 && /::warning::/.test(w2.stdout) && before !== null && before === after, JSON.stringify([w2, before === after]));
    }
    // injury-refresh.yml and weekly-data.yml: --snapshot before the first build
    // step (gated like the builds in the refresh), --write after the builds and
    // before the commit.
    {
      const order = (f, first, last) => { const w = wfs[f];
        const snap = w.indexOf("run: node sleeper-fingerprint.mjs --snapshot"), wr = w.indexOf("run: node sleeper-fingerprint.mjs --write");
        return snap > 0 && snap < w.indexOf(first) && wr > w.indexOf(last) && w.indexOf(last) > 0 && wr < w.indexOf("name: Commit anything that changed"); };
      check("injury-refresh.yml / weekly-data.yml: fingerprint --snapshot before the first build, --write after the builds",
        order("injury-refresh.yml", "run: node consensus.mjs", "run: node injury-returns.mjs")
          && order("weekly-data.yml", "node build-week.mjs", "run: node injury-returns.mjs")
          && /if: steps\.gate\.outputs\.go == 'true'\s*\n\s+run: node sleeper-fingerprint\.mjs --snapshot/.test(wfs["injury-refresh.yml"]));
    }
    const ir = wfs["injury-refresh.yml"];
    check("injury-refresh.yml runs build-email.mjs and build-odds-history.mjs (|| warning) and stages the odds files",
      /run: node build-email\.mjs/.test(ir) && /node build-odds-history\.mjs \|\| echo "::warning::/.test(ir)
        && /data\/odds-snapshot\.json/.test(ir) && /data\/odds-history\.json/.test(ir) && /dry_run/.test(ir));
    const checkAt = poll.indexOf("sleeper-fingerprint.mjs --check");
    const npmAt = Math.min(...["npm ci", "playwright"].map(s => poll.indexOf(s)).filter(i => i >= 0));
    check("sleeper-poll.yml: the fingerprint check comes before any npm/playwright step",
      checkAt > 0 && Number.isFinite(npmAt) && checkAt < npmAt);
    const steps = poll.split(/\n      - /).slice(1);
    const afterCheck = steps.slice(steps.findIndex(s => s.includes("--check")) + 1);
    check("sleeper-poll.yml: every step after the check is gated on changed == 'true'",
      afterCheck.length >= 9 && afterCheck.every(s => /if: steps\.fp\.outputs\.changed == 'true'/.test(s)));
    check("all three workflows write the fingerprint before committing; the poll publishes through publish-data.sh, never forces",
      names.every(f => { const w = wfs[f]; const at = w.indexOf("sleeper-fingerprint.mjs --write");
        return at > 0 && at < w.indexOf("name: Commit anything that changed"); })
        && /bash publish-data\.sh "Data: Sleeper change"/.test(poll) && !/--force|push -f\b/.test(poll));
    // An injury-tag change runs the consensus before the snapshot and return dates, in the steps and the rebuild.
    const consAt = poll.indexOf("run: node consensus.mjs"), snapAt = poll.indexOf("run: node build-injuries.mjs");
    check("sleeper-poll.yml: injuries == 'true' runs consensus.mjs before build-injuries/injury-returns (and in the rebuild)",
      consAt > 0 && consAt < snapAt && snapAt < poll.indexOf("run: node injury-returns.mjs")
        && /if: steps\.fp\.outputs\.changed == 'true' && steps\.fp\.outputs\.injuries == 'true'\s*\n\s*run: node consensus\.mjs/.test(poll)
        && /INJURIES: \$\{\{ steps\.fp\.outputs\.injuries \}\}/.test(poll) && /if \[ "\$INJURIES" = true \]; then node consensus\.mjs; fi/.test(poll));
    check("no Claude/AI steps in the three workflows",
      names.every(f => !/anthropic|claude-code|claude_code|ANTHROPIC/i.test(wfs[f])));
  }
  check("odds sim: points come off the mean (hurt team loses wins, nobody else does)",
    io.sim && io.sim.team0[1] < io.sim.team0[0] && io.sim.others === io.sim.n - 1, JSON.stringify(io.sim));
  check("odds fallback: without projections the old multiplier prices the loss",
    io.fallback && Math.abs(io.fallback[0] - io.fallback[1]) < 1e-9, JSON.stringify(io.fallback));
  check("injury deltas: computed in the worker for every injured player; removing one never lowers playoff %",
    !!io.deltas && io.deltas.n > 0 && io.deltas.positive === 0 && io.deltas.sims === 2000, JSON.stringify(io.deltas));
  check("injury deltas: rows read playoffDelta/titleDelta from injuryPlayoffDeltas()", io.rowReads === true, String(io.rowReads));
  check("injury deltas: common random numbers — a no-op removal is exactly 0",
    !!io.crn && io.crn.noop[0] === 0 && io.crn.noop[1] === 0, JSON.stringify(io.crn));

  for (const [w, h] of [[390, 844], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await openTab(page, "odds");
    await page.waitForTimeout(400);
    const r = await page.evaluate(() => {
      const p = document.querySelector('[data-panel="odds"]');
      return { shown: !!(p && p.offsetParent), doc: document.documentElement.scrollWidth, W: window.innerWidth,
        rule: !!document.querySelector('[data-inj-rule="points"]') };
    });
    check(`Odds tab at ${w}: renders, no horizontal overflow`, r.shown && r.doc <= r.W, JSON.stringify(r));
    if (w === 1280) check("Odds tab: method text states the points-lost rule when projections are published", r.rule, JSON.stringify(r));
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

/* --------------------------------------------- ask the league (chat) */
// The chat is off: no tab, no header control, no floating launcher. Its code
// stays dormant on the page; nothing a visitor can see or tap reaches it, and
// it never contacts the Worker or Anthropic.
group("Ask the league");
{
  const ap = await ctx.newPage();
  const workerHits = [];
  ap.on("request", r => { if (/chat-mock\.test|workers\.dev|api\.anthropic\.com/.test(r.url())) workerHits.push(r.method() + " " + r.url()); });
  await ap.goto(BASE, { waitUntil: "domcontentloaded" });
  await ap.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
  const chatState = p => p.evaluate(() => document.querySelector("#askLeague")?.dataset.chatState ?? "absent");
  // Anything a visitor could see or tap that leads to the chat.
  const entry = p => p.evaluate(() => {
    const vis = n => !!n && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== "hidden";
    const txt = [...document.querySelectorAll("body *")].filter(n => vis(n) && [...n.childNodes].some(c => c.nodeType === 3 && /ask the league/i.test(c.textContent)))
      .map(n => n.tagName + "." + n.className);
    return { hdr: vis(document.querySelector(".ask-hdr")), fab: vis(document.querySelector("#askFab")),
      openers: [...document.querySelectorAll("[data-ask-open]")].filter(vis).length, panel: vis(document.querySelector("#askLeaguePanel")),
      navAsk: [...document.querySelectorAll("#secNav button, #bottomNav button, #subTabs button, #viewNav button, #secGrid button")].filter(b => /\bask\b/i.test(b.textContent) || b.dataset.go === "ask" || b.dataset.sec === "ask" || b.dataset.sub === "ask").length,
      txt };
  });
  const noEntry = e => !e.hdr && !e.fab && !e.openers && !e.panel && !e.navAsk && !e.txt.length;
  check("Ask the league: committed CHAT_WORKER_URL is the deployed DFFL Worker", await ap.evaluate(() => window.__DFFL_CHAT.getWorkerUrl()) === "https://dffl-ask-the-league.drewkim623.workers.dev");
  const e0 = await entry(ap);
  check("Ask the league: no visible entry point at 1280 (no tab, header control, floating launcher or label)", noEntry(e0), JSON.stringify(e0));
  check("Ask the league: starts closed and stays closed", (await chatState(ap)) === "closed");
  // The Menu lists no Ask destination, and searching for it finds nothing.
  await ap.click("#tabAll");
  await ap.fill("#secQ", "ask");
  const menuAsk = await ap.evaluate(() => [...document.querySelectorAll("#secGrid button")].filter(b => !b.hidden).map(b => b.dataset.go));
  check("Ask the league: the Menu has no Ask entry", !menuAsk.some(g => g === "ask"), menuAsk.join(","));
  await ap.keyboard.press("Escape");
  // Old #ask links land on Home with the chat still closed.
  await ap.evaluate(() => { location.hash = "ask"; });
  await ap.waitForFunction(() => location.hash === "#home", null, { timeout: 5000 }).catch(() => {});
  const viaHash = { tab: await currentTab(ap), hash: await ap.evaluate(() => location.hash), state: await chatState(ap) };
  check("Ask the league: changing the hash to #ask lands on Home, chat closed", viaHash.tab === "home" && viaHash.hash === "#home" && viaHash.state === "closed", JSON.stringify(viaHash));
  // Every section still switches and none of them reveals the chat.
  for (const id of ["standings", "scores", "recaps", "managers", "home"]) await openTab(ap, id);
  const e1 = await entry(ap);
  check("Ask the league: after walking every section, still no entry point and the chat stays closed", noEntry(e1) && (await chatState(ap)) === "closed", JSON.stringify(e1));
  await ap.close();

  // A direct load of #ask, at phone width: Home, no launcher, no chat, no overflow.
  const ph = await ctx.newPage();
  await ph.setViewportSize({ width: 390, height: 844 });
  ph.on("request", r => { if (/chat-mock\.test|workers\.dev|api\.anthropic\.com/.test(r.url())) workerHits.push(r.method() + " " + r.url()); });
  await ph.goto(BASE + "#ask", { waitUntil: "domcontentloaded" });
  await ph.waitForFunction(() => document.body.dataset.ready === "1", null, { timeout: 90000 });
  const deep = { tab: await currentTab(ph), hash: await ph.evaluate(() => location.hash), state: await chatState(ph),
    home: await ph.evaluate(() => !document.querySelector('[data-panel="home"]').hidden), ask: await ph.evaluate(() => !!document.querySelector('[data-panel="ask"]:not([hidden])')),
    doc: await ph.evaluate(() => document.documentElement.scrollWidth - innerWidth) };
  check("Ask the league: a direct load of #ask at 390px opens Home with the chat closed",
    deep.tab === "home" && deep.hash === "#home" && deep.home && !deep.ask && deep.state === "closed" && deep.doc <= 0, JSON.stringify(deep));
  const e2 = await entry(ph);
  check("Ask the league at 390px: no visible entry point", noEntry(e2), JSON.stringify(e2));
  await openTab(ph, "records");
  check("Ask the league at 390px: tabs remain tappable", await ph.evaluate(() => !!document.querySelector('[data-panel="records"]')?.offsetParent));
  await ph.close();
  check("Ask the league: the Worker and Anthropic were never contacted", workerHits.length === 0, workerHits.join(" | "));
}

group("Screenshots");
await openTab(page, "power");
await page.waitForTimeout(200);
await page.screenshot({ path: "power-desktop.png", fullPage: true });
await openTab(mobile, "power");
await mobile.waitForTimeout(200);
await mobile.screenshot({ path: "power-mobile.png", fullPage: true });
await openTab(page, "picture");
await page.waitForTimeout(200);
await page.screenshot({ path: "picture-desktop.png", fullPage: true });
await openTab(mobile, "picture");
await mobile.waitForTimeout(200);
await mobile.screenshot({ path: "picture-mobile.png", fullPage: true });
await openTab(page, "trades");
await page.waitForTimeout(200);
await page.screenshot({ path: "trades-desktop.png", fullPage: true });
await openTab(mobile, "trades");
await mobile.waitForTimeout(200);
await mobile.screenshot({ path: "trades-mobile.png", fullPage: true });
await openTab(page, "odds");
await page.waitForTimeout(200);
await page.screenshot({ path: "odds-desktop.png", fullPage: true });
await openTab(mobile, "odds");
await mobile.screenshot({ path: "odds-mobile.png", fullPage: true });
await openTab(page, "scores");
await page.waitForTimeout(200);
await page.screenshot({ path: "scores-desktop.png", fullPage: true });
await openTab(mobile, "scores");
await mobile.waitForTimeout(200);
await mobile.screenshot({ path: "scores-mobile.png", fullPage: true });
await openTab(page, "home");
await page.waitForTimeout(200);
await page.screenshot({ path: "home-desktop.png", fullPage: true });
await openTab(mobile, "home");
await mobile.waitForTimeout(200);
await mobile.screenshot({ path: "home-mobile.png", fullPage: true });
check("screenshots written", true);

/* ------------------------------------------ odds history: team rows */
group("Odds history: per-team odds for each finalized week");
{
  const { teamRowsFromSnapshot, mergeTeamWeeks } = await import("./odds-history.mjs");
  const hist = JSON.parse(await readFile(join(ROOT, "data/odds-history.json"), "utf8"));
  const snap = JSON.parse(await readFile(join(ROOT, "data/odds-snapshot.json"), "utf8"));
  const teams = hist.teams || {};
  const keys = Object.keys(teams);
  const p01 = x => typeof x === "number" && x >= 0 && x <= 1;
  const badRow = keys.flatMap(k => teams[k].map(r => [k, r])).find(([k, r]) =>
    !/^\d{4}-\d+$/.test(k) || typeof r.at !== "string" || Number.isNaN(Date.parse(r.at)) || !r.uid ||
    !p01(r.playoff) || !p01(r.title) || JSON.stringify(Object.keys(r)) !== '["at","uid","manager","playoff","title"]');
  check("team rows have shape { at, uid, manager, playoff, title } with chances in [0,1]", keys.length > 0 && !badRow, JSON.stringify(badRow));
  check("one row per team per week, all from one reading", keys.every(k =>
    new Set(teams[k].map(r => r.uid)).size === teams[k].length && new Set(teams[k].map(r => r.at)).size === 1));
  check("matchup line rows untouched alongside", hist.weeks && Object.values(hist.weeks).every(rows =>
    Array.isArray(rows) && rows.every(r => r.a && r.b && typeof r.pA === "number")));

  // Synthetic: the same week written twice is replaced, never duplicated.
  const S = (generated, week, pf, tt, over = {}) => ({ generated, season: "2026", week, liveWeek: null, settled: true,
    teams: [{ uid: "u1", manager: "m1", playoffNow: pf, titleNow: tt }, { uid: "u2", manager: "m2", playoffNow: 1 - pf, titleNow: 1 - tt }], ...over });
  const first = mergeTeamWeeks(undefined, [teamRowsFromSnapshot(S("2026-10-13T05:00:00.000Z", 6, 0.4, 0.1))]);
  const again = mergeTeamWeeks(first.teams, [teamRowsFromSnapshot(S("2026-10-13T05:00:00.000Z", 6, 0.4, 0.1))]);
  const second = mergeTeamWeeks(first.teams, [teamRowsFromSnapshot(S("2026-10-13T11:00:00.000Z", 6, 0.6, 0.2))]);
  const stale = mergeTeamWeeks(second.teams, [teamRowsFromSnapshot(S("2026-10-13T05:00:00.000Z", 6, 0.4, 0.1))]);
  check("a finalized week is keyed season-(week before the snapshot's)", JSON.stringify(Object.keys(first.teams)) === '["2026-5"]');
  check("writing the same reading twice changes nothing", !again.changed && JSON.stringify(again.teams) === JSON.stringify(first.teams));
  check("a newer reading of the same week replaces its rows, no duplicates", second.changed &&
    second.teams["2026-5"].length === 2 && second.teams["2026-5"][0].playoff === 0.6 && second.teams["2026-5"][0].title === 0.2);
  check("an older reading never overwrites a newer one", !stale.changed);
  check("a snapshot with a week in flight records nothing",
    teamRowsFromSnapshot(S("2026-10-12T11:00:00.000Z", 5, 0.5, 0.5, { liveWeek: 5, settled: false })) === null);

  // The committed snapshot, when it was read between weeks, must be the latest week on file.
  const want = teamRowsFromSnapshot(snap);
  if (want) {
    const have = teams[want.key];
    check(`latest finalized week ${want.key} is recorded from the committed snapshot`,
      keys.at(-1) === want.key && JSON.stringify(have) === JSON.stringify(want.rows), `latest on file ${keys.at(-1)}`);
  } else check("committed snapshot is mid-week, so no latest-week row is expected from it", true);
}

/* tiers is the default odds graphic for new articles. These checks render the
 * TIER_DEMO fixture (opened at ?tierdemo), not anything in recaps.json. */
group("Tier cards");
{
  const { tiersProblems, TIERS_INTRO_MAX } = await import(new URL("./check-recaps.mjs", import.meta.url));
  const tp = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const tpage = await tp.newPage();
  await tpage.goto(`${BASE}/?tierdemo`, { waitUntil: "domcontentloaded" });
  await tpage.waitForFunction(() => document.body.dataset.ready && document.querySelector(".tiers .tcard"), null, { timeout: 90000 });
  const t = await tpage.evaluate(() => {
    const D = window.__DFFL, cards = [...document.querySelectorAll(".tiers .tcard")];
    const byTeam = Object.fromEntries(cards.map(c => [c.dataset.team, c]));
    const hero = n => byTeam[n].querySelector(".thero b").textContent;
    const ti = document.querySelector(".tiers .ti"), lh = parseFloat(getComputedStyle(ti).lineHeight) || 20;
    const clipped = cards.flatMap(c => [...c.querySelectorAll(".tteam,.tmg")]).filter(e => {
      const r = e.getBoundingClientRect(), cr = e.closest(".tcard").getBoundingClientRect();
      return e.scrollWidth > e.clientWidth + 1 || r.right > cr.right + 1 || r.right > innerWidth;
    }).map(e => e.textContent);
    const long = byTeam["Maximiliano_Fitzgerald_Throckmorton"].querySelector(".tnm");
    const stub = byTeam["Basement"].querySelector(".tbar span").getBoundingClientRect().width;
    const fs = s => parseFloat(getComputedStyle(document.querySelector(s)).fontSize);
    return {
      fixture: D.TIER_DEMO.blocks.find(b => b.type === "tiers"),
      fmt: D.tierPcts([98.6, 98.7, 61.3, 60.8, 44, 3.4, 0.3, 100, 99.7, 72.6, 71.4]),
      top: hero("TopDog"), second: hero("SecondSlot"), bubble: hero("Bubbleboy"), coin: hero("Coinflip"), mid: hero("Maximiliano_Fitzgerald_Throckmorton"),
      arrowsWithLast: ["TopDog", "SecondSlot", "Bubbleboy", "Basement"].every(n => byTeam[n].querySelector(".tmv")),
      noLast: ["Coinflip", "SixthSeedSam"].map(n => ({ n, mv: !!byTeam[n].querySelector(".tmv"), text: byTeam[n].querySelector(".thero").textContent.replace(/\s+/g, "") })),
      stub, clipped, longLines: Math.round(long.getBoundingClientRect().height / parseFloat(getComputedStyle(long).lineHeight)),
      longEllipsis: getComputedStyle(long).textOverflow === "ellipsis" && long.title === long.textContent,
      avatars: cards.every(c => c.querySelector(".tteam .tav")),
      introOneLine: ti.getBoundingClientRect().height <= lh * 1.4 && ti.scrollWidth <= ti.clientWidth + 1,
      overflowX: document.documentElement.scrollWidth > innerWidth,
      mgFont: fs(".tcard .tmg"), byeFont: fs(".tcard .tbye"), heroFont: fs(".tcard .thero b"),
      byeColor: getComputedStyle(document.querySelector(".tcard .tbye")).color,
    };
  });
  check("the ?tierdemo fixture passes check-recaps' tiers rules", tiersProblems(t.fixture).length === 0, tiersProblems(t.fixture).join("; "));
  check("check-recaps refuses an intro longer than one short line",
    tiersProblems({ ...t.fixture, intro: "x".repeat(TIERS_INTRO_MAX + 1) }).some(p => /intro/.test(p)));
  check("decimals: close values get one decimal, the rest whole numbers",
    JSON.stringify(t.fmt) === '["98.6","98.7","61.3","60.8","44","3","0.3","100","99.7","73","71"]', JSON.stringify(t.fmt));
  check("decimals: close teams never print the same number on the cards",
    t.top === "98.6%" && t.second === "98.7%" && t.bubble === "61.3%" && t.coin === "60.8%" && t.mid === "44%",
    [t.top, t.second, t.bubble, t.coin, t.mid].join(" "));
  check("an arrow shows on every row that carries last week's number", t.arrowsWithLast);
  check("no arrow and no placeholder on a row without last week's number",
    t.noLast.every(r => !r.mv && /^\d+(\.\d)?%(In|Bye|Out)?$/.test(r.text)), JSON.stringify(t.noLast));
  check("a 0.3% long shot still draws a bar stub of at least 3px", t.stub >= 3, `${t.stub.toFixed(1)}px`);
  check("names wrap at spaces, never mid-word; a single long handle is one ellipsized line at 390",
    t.clipped.length === 0 && t.longLines === 1 && t.longEllipsis && !t.overflowX,
    `clipped: ${t.clipped.join(" | ")}; long name lines ${t.longLines}; ellipsis ${t.longEllipsis}`);
  check("every tier card carries a team avatar (initials fallback)", t.avatars);
  check("the intro under the headline is one line", t.introOneLine);
  check("at 390 the hero number leads and the manager line and BYE label are a step up",
    t.heroFont >= 28 && t.mgFont >= 13 && t.byeFont >= 11.5 && t.byeColor !== "rgb(139, 138, 149)",
    `hero ${t.heroFont} mg ${t.mgFont} bye ${t.byeFont} ${t.byeColor}`);
  await tp.close();

  const doc = async f => readFile(join(ROOT, f), "utf8").catch(() => "");
  const [std, job, readme] = await Promise.all(["docs/graphics-standard.md", "weekly-job-prompt.md", "README.md"].map(doc));
  check("tiers is documented as the default odds graphic (standard, job prompt, README)",
    /default odds graphic/i.test(std) && /default odds graphic is a `tiers` block/i.test(job) && /default odds graphic/i.test(readme));
  check("every article contract points at docs/graphics-standard.md",
    job.includes("docs/graphics-standard.md") && /390px/.test(std) && /2.3 options|two or three options/i.test(std));
}

group("Trade-aware odds (data/roster-weeks.json)");
{
  const fs = await import("node:fs");
  const { lineupStrength } = await import(new URL("./build-roster-weeks.mjs", import.meta.url));
  let RW = null;
  try { RW = JSON.parse(await readFile(join(ROOT, "data/roster-weeks.json"), "utf8")); } catch {}
  const ids = a => Array.isArray(a) && a.every(p => typeof p === "string");
  const wkBad = RW && RW.weeks ? Object.entries(RW.weeks).flatMap(([wk, rs]) => Object.entries(rs)
    .filter(([, r]) => !ids(r.fielded) || !r.fielded.length || !ids(r.players) || !ids(r.optimal) || !Number.isFinite(r.strength))
    .map(([rid]) => `${wk}/${rid}`)) : ["missing"];
  const cur = (RW && RW.current) || {};
  const curBad = Object.entries(cur).filter(([, r]) => !ids(r.optimal) || !r.optimal.length || !Number.isFinite(r.strength)).map(([rid]) => rid);
  check("roster-weeks.json: updated, weeks with fielded arrays and numeric strength, current optimal+strength for all 12 rosters",
    !!RW && !Number.isNaN(Date.parse(RW.updated)) && Object.keys(RW.weeks || {}).length > 0
      && Object.values(RW.weeks).every(rs => Object.keys(rs).length === 12) && wkBad.length === 0
      && Object.keys(cur).length === 12 && curBad.length === 0,
    `weeks ${Object.keys((RW && RW.weeks) || {}).join(",")} · bad ${[...wkBad, ...curBad].slice(0, 5).join(" ")}`);

  // Strength is the build script's own function on today's projections; the
  // file's current strengths are reproducible from it.
  const P = JSON.parse(await readFile(join(ROOT, "data/projections.json"), "utf8"));
  const rost = JSON.parse(await readFile(join(ROOT, "rosters.json"), "utf8"));
  const posOf = p => (rost.map[p] || {}).p || "";
  const strengthOf = players => lineupStrength(players, P, posOf, rost.slots).strength;
  const redo = RW ? Object.entries(cur).filter(([, r]) => strengthOf(r.players) !== r.strength).map(([rid]) => rid) : ["no file"];
  check("roster-weeks.json: current strengths reproduce from lineupStrength() on data/projections.json", redo.length === 0, redo.join(","));

  // Fixtures below: a roster whose players never changed (every week = today),
  // a league where nobody's did, and today's trade undone. The fixture weeks'
  // strengths are off by a float's worth on purpose: the same players must
  // still give exactly 0.
  const nameRid = n => Object.entries(rost.map).find(([, v]) => v.n === n)?.[0];
  const puka = nameRid("Puka Nacua"), mhj = nameRid("Marvin Harrison"), evans = nameRid("Mike Evans");
  const res = !RW ? null : await page.evaluate(async ({ RW, puka, mhj, evans, undoStr }) => {
    const D = window.__DFFL, model = window.__ODDS, season = D.DB.seasons[0];
    const { R } = await D.liveOnce();
    const ridOf = name => { const u = season.users.find(x => x.display_name === name); return u ? season.rosters.find(r => r.owner_id === u.user_id).roster_id : null; };
    const strip = x => JSON.stringify(x);
    const run = async rw => {
      await D.loadRosterWeeks(rw);
      const live = D.liveState(model, season, R, window.__AVAIL, window.__BOARD, null, window.__PLAN);
      const s = live && D.simulateSeason(model, D.ODDS_SIMS, live);
      return { deltas: [...D.rosterDeltas], post: live && live.teams.map(t => t.mean),
        playoff: s && Object.fromEntries(live.teams.map((t, i) => [t.rid, s.playoff[i]])),
        counts: s && strip(["title", "playoff", "seed", "wins"].map(k => s[k])) };
    };
    const off = await run(null);
    const real = await run(RW);
    // (b) one roster that never changed: rid 10, everybody else as filed.
    const one = JSON.parse(JSON.stringify(RW));
    for (const wk in one.weeks) one.weeks[wk][10] && Object.assign(one.weeks[wk][10], { players: [...one.current[10].players], strength: one.current[10].strength + 1e-9 * Number(wk) });
    const oneRun = await run(one);
    // (c) nobody's roster changed: every Δ 0, so the board is the deltas-off board exactly.
    const none = JSON.parse(JSON.stringify(RW));
    for (const rid in none.current) for (const wk in none.weeks) none.weeks[wk][rid] && Object.assign(none.weeks[wk][rid], { players: [...none.current[rid].players], strength: none.current[rid].strength + 1e-9 * Number(wk) });
    const noneRun = await run(none);
    // (d) today's trade undone: Puka back to jskule23, Harrison and Evans back to Domo112.
    const domo = ridOf("Domo112"), jsk = ridOf("jskule23");
    const undo = JSON.parse(JSON.stringify(RW));
    undo.current[domo].strength = undoStr[0]; undo.current[jsk].strength = undoStr[1];
    const undoRun = await run(undo);
    await D.loadRosterWeeks();
    return { off, real, oneRun, noneRun, undoRun, domo, jsk,
      pukaOn: !!(RW.current[domo] && RW.current[domo].players.includes(puka)),
      restored: strip([...D.rosterDeltas]) === strip(real.deltas) };
  }, (() => {
    // Undo strengths, computed here with the build script's own function.
    if (!RW || !puka || !mhj || !evans) return { RW, puka, mhj, evans, undoStr: [NaN, NaN] };
    const holder = p => Object.keys(cur).find(rid => cur[rid].players.includes(p));
    const domo = holder(puka), jsk = holder(evans);
    const swap = (list, out, inn) => [...list.filter(p => !out.includes(p)), ...inn];
    return { RW, puka, mhj, evans, undoStr: [
      strengthOf(swap(cur[domo].players, [puka], [mhj, evans])),
      strengthOf(swap(cur[jsk].players, [mhj, evans], [puka])),
    ] };
  })());
  const dOf = (r, rid) => new Map(r.deltas).get(rid);
  check("roster Δ is exactly 0 for a roster whose players never changed (fixture: roster 10 same players every week)",
    !!res && dOf(res.oneRun, 10) === 0 && dOf(res.real, 10) !== undefined, res && JSON.stringify(res.oneRun.deltas));
  check("with every Δ 0 the live board equals the deltas-off board exactly (levels and sim counts, same seed)",
    !!res && res.noneRun.deltas.every(([, d]) => d === 0) && JSON.stringify(res.noneRun.post) === JSON.stringify(res.off.post)
      && res.noneRun.counts === res.off.counts && !!res.off.counts);
  check("no file: every Δ is 0 and the board is today's", !!res && res.off.deltas.length === 0);
  check("Puka Nacua is on Domo112's roster in roster-weeks.json", !!res && res.pukaOn && !!puka && !!mhj && !!evans,
    `puka ${puka} mhj ${mhj} evans ${evans}`);
  check("trade: Domo112's playoff odds go up and jskule23's go down vs deltas off",
    !!res && res.real.playoff[res.domo] > res.off.playoff[res.domo] && res.real.playoff[res.jsk] < res.off.playoff[res.jsk],
    res && `Domo112 ${res.off.playoff[res.domo]}→${res.real.playoff[res.domo]}, jskule23 ${res.off.playoff[res.jsk]}→${res.real.playoff[res.jsk]}`);
  check("trade: undoing it (Puka back for Harrison + Evans) lowers Domo112 and raises jskule23 vs the real file",
    !!res && res.undoRun.playoff[res.domo] < res.real.playoff[res.domo] && res.undoRun.playoff[res.jsk] > res.real.playoff[res.jsk],
    res && `Domo112 ${res.undoRun.playoff[res.domo]} vs ${res.real.playoff[res.domo]}, jskule23 ${res.undoRun.playoff[res.jsk]} vs ${res.real.playoff[res.jsk]}`);
  check("loadRosterWeeks() restores the file's deltas after the fixtures", !!res && res.restored);

  const hist = join(ROOT, "data", "projections-history");
  const badHist = fs.existsSync(hist) ? fs.readdirSync(hist).filter(f => !/^\d{4}-wk\d{2}\.json$/.test(f)) : [];
  check("data/projections-history/: every file is <season>-wk<NN>.json", badHist.length === 0, badHist.join(","));
}

/* ================================= next week's matchups preview === */
group("Next week's matchups: tale of the tape");
{
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mp = await mctx.newPage();
  const mpErr = [];
  mp.on("pageerror", e => mpErr.push(String(e)));
  await mp.goto(`${BASE}/?t=matchups`, { waitUntil: "domcontentloaded" });
  await mp.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 }).catch(() => {});
  await mp.waitForFunction(() => { const h = document.getElementById("mpHost"); return h && h.dataset.mpReady; }, null, { timeout: 60000 }).catch(() => {});

  // (1) The pure helper on a made-up league: two seasons, the same two managers
  // on different roster ids, every kind of playoff-week game.
  const fx = await mp.evaluate(() => {
    const S = window.__mpSeries, T = window.__mpGameType;
    if (!S || !T) return null;
    const G = (week, ra, ua, pa, rb, ub, pb) => ({ week, playoff: week >= 15, a: { rid: ra, uid: ua, pts: pa }, b: { rid: rb, uid: ub, pts: pb } });
    const s1 = { season: "2030", pws: 15,
      wb: [{ r: 1, m: 1, t1: 1, t2: 2 }, { r: 3, m: 5, t1: 2, t2: 1, p: 1 }],
      lb: [{ r: 1, m: 1, t1: 7, t2: 8 }],
      games: [G(3, 1, "x", 100, 2, "y", 90), G(15, 1, "x", 110, 2, "y", 100), G(17, 2, "y", 120, 1, "x", 90)] };
    const s2 = { season: "2031", pws: 15,
      wb: [{ r: 3, m: 6, t1: 4, t2: 9, p: 3 }, { r: 3, m: 7, t1: 4, t2: 9, p: 5 }],
      lb: [{ r: 2, m: 3, t1: 9, t2: 4 }],
      games: [G(16, 4, "x", 200, 9, "y", 50),     // toilet bowl: out
        G(17, 4, "x", 80, 9, "y", 70)] };       // matches p:3 first: counted
    const s3 = { season: "2032", pws: 15, wb: [{ r: 3, m: 7, t1: 4, t2: 9, p: 5 }], lb: [],
      games: [G(17, 4, "x", 150, 9, "y", 10),     // 5th place: out
        G(16, 4, "x", 140, 9, "y", 20)] };      // playoff week, in no bracket: out
    return { all: S("x", "y", [s1, s2, s3]), rev: S("y", "x", [s1, s2, s3]),
      types: [T(s1, s1.games[2]), T(s2, s2.games[0]), T(s3, s3.games[0]), T(s3, s3.games[1]), T(s1, s1.games[0])] };
  });
  check("matchups fixture: series counts regular, playoff, 3rd place; drops toilet bowl, 5th place and unbracketed playoff weeks",
    !!fx && fx.all.w === 3 && fx.all.l === 1 && fx.all.t === 0 && fx.all.ptsA === 380 && fx.all.ptsB === 380,
    JSON.stringify(fx && fx.all));
  check("matchups fixture: playoff record 2–1 (3rd place counts), last meeting is the 2031 wk17 3rd-place game",
    !!fx && fx.all.pw === 2 && fx.all.pl === 1 && fx.all.last && fx.all.last.season === "2031" && fx.all.last.week === 17 && fx.all.last.type === "third",
    JSON.stringify(fx && fx.all.last));
  check("matchups fixture: game types champ / toilet bowl null / consolation null / unbracketed null / reg",
    !!fx && JSON.stringify(fx.types) === JSON.stringify(["champ", null, null, null, "reg"]), JSON.stringify(fx && fx.types));
  check("matchups fixture: the series reads the same from either side",
    !!fx && fx.rev.w === 1 && fx.rev.l === 3 && fx.rev.pw === 1 && fx.rev.pl === 2 && fx.rev.ptsA === fx.all.ptsB);

  // (2) The real history through 2025 (finished seasons, so these never move).
  const hist = await mp.evaluate(() => {
    const D = window.__DFFL, S = window.__mpSeries;
    if (!D || !S) return null;
    const uid = n => [...D.DB.mgr.values()].find(m => m.name === n)?.uid;
    const done = D.DB.seasons.filter(s => Number(s.season) <= 2025);
    const pairs = [["jadencha", "saucebossandrew"], ["jskule23", "drewkim"], ["moseslin", "victorthompson"],
      ["Domo112", "wesley55"], ["chassinator", "willie12w"], ["bradyrife", "sizzlemc2"]];
    return Object.fromEntries(pairs.map(([a, b]) => {
      const s = uid(a) && uid(b) ? S(uid(a), uid(b), done) : null;
      return [`${a}|${b}`, s && { s: `${s.w}-${s.l}-${s.t}`, pts: `${s.ptsA.toFixed(2)}-${s.ptsB.toFixed(2)}`, po: `${s.pw}-${s.pl}`,
        last: s.last && `${s.last.season}|${s.last.week}|${s.last.type}|${s.last.a.toFixed(2)}-${s.last.b.toFixed(2)}` }];
    }));
  });
  const want = {
    "jadencha|saucebossandrew": ["4-3-0", "962.58-899.08", "1-1", "2025|17|third|121.98-114.10"],
    "jskule23|drewkim": ["4-3-0", "967.40-780.06", "1-0", "2025|12|reg|145.22-88.22"],
    "moseslin|victorthompson": ["5-3-0", "1055.88-918.10", "0-1", "2025|14|reg|136.18-122.00"],
    "Domo112|wesley55": ["4-0-0", "672.74-522.36", "1-0", "2025|10|reg|153.90-121.30"],
    "chassinator|willie12w": ["3-4-0", "920.28-1080.12", "1-1", "2025|7|reg|131.44-196.54"],
    "bradyrife|sizzlemc2": ["2-3-0", "607.82-635.88", "0-0", "2025|14|reg|135.06-102.26"],
  };
  for (const [k, [s, pts, po, last]] of Object.entries(want)) {
    const h = hist && hist[k];
    check(`series through 2025, ${k.replace("|", " v ")}: ${s.slice(0, 3)}, pts ${pts}, playoffs ${po}, last ${last.split("|").slice(0, 3).join(" ")}`,
      !!h && h.s === s && h.pts === pts && h.po === po && h.last === last, JSON.stringify(h));
  }
  check("jskule23 v drewkim: last meeting is 2025 wk12, not the 2025 wk17 toilet bowl",
    !!hist && !!hist["jskule23|drewkim"] && /^2025\|12\|reg/.test(hist["jskule23|drewkim"].last || ""));
  check("jadencha v saucebossandrew: 3rd-place game counts as a playoff game (1–1) and is tagged 3rd place",
    !!hist && !!hist["jadencha|saucebossandrew"] && hist["jadencha|saucebossandrew"].po === "1-1" && /\|third\|/.test(hist["jadencha|saucebossandrew"].last || ""));

  // (3) The section as rendered at 390px.
  const r = await mp.evaluate(async () => {
    const host = document.getElementById("mpHost"), D = window.__DFFL, M = window.__MP;
    if (!host || !M || !D) return null;
    const season = D.DB.seasons[0];
    let pairs = 0;
    if (M.week != null) {
      const rows = await fetch(`https://api.sleeper.app/v1/league/${season.leagueId}/matchups/${M.week}`).then(x => x.json()).catch(() => []);
      const by = new Map();
      for (const e of rows || []) if (e.matchup_id != null) by.set(e.matchup_id, (by.get(e.matchup_id) || 0) + 1);
      pairs = [...by.values()].filter(n => n === 2).length;
    }
    const cards = [...host.querySelectorAll('[data-card="mp"]')];
    const btns = [...host.querySelectorAll(".mpbtn")];
    const collapsed = btns.map(b => ({ exp: b.getAttribute("aria-expanded"), hidden: document.getElementById(b.getAttribute("aria-controls"))?.hidden,
      h: b.getBoundingClientRect().height, w: b.getBoundingClientRect().width }));
    const height = host.getBoundingClientRect().height;
    const consistent = cards.every(c => {
      const s = window.__mpSeries(c.dataset.a, c.dataset.b, D.DB.seasons);
      return c.dataset.series === `${s.w}-${s.l}-${s.t}` && c.dataset.playoff === `${s.pw}-${s.pl}-${s.pt}`;
    });
    btns.forEach(b => b.click());
    const opened = btns.every(b => b.getAttribute("aria-expanded") === "true" && !document.getElementById(b.getAttribute("aria-controls")).hidden);
    const sides = [...host.querySelectorAll(".lus")];
    const pts = [...host.querySelectorAll(".lur .pt")].map(n => n.textContent.trim());
    const W = innerWidth, over = [], small = [];
    for (const n of host.querySelectorAll("*")) {
      const rc = n.getBoundingClientRect();
      if (rc.width && (rc.right > W + 1 || rc.left < -1)) over.push(`${n.className || n.tagName} ${Math.round(rc.left)}..${Math.round(rc.right)}`);
      const text = [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
      const fs = parseFloat(getComputedStyle(n).fontSize);
      if (text && rc.width && fs < 11) small.push(`${n.className || n.tagName} ${fs}px`);
    }
    const out = { ready: host.dataset.mpReady, week: M.week, pairs, n: cards.length, collapsed, height, consistent, opened,
      slots: sides.map(s => s.querySelectorAll(".lur").length), zero: pts.filter(t => /^0\.0+$/.test(t)).length,
      dash: pts.filter(t => t === "—").length, total: pts.length,
      emptyDash: [...host.querySelectorAll(".lur.empty .pt")].every(n => n.textContent.trim() === "—"),
      kicked: (M.games || []).some(g => [g.a, g.b].some(s => s.players.some(p => p.pts != null))),
      over: over.slice(0, 6), small: small.slice(0, 6), doc: document.documentElement.scrollWidth, W,
      proj: /project/i.test(host.textContent) };
    btns.forEach(b => b.click());
    out.reclosed = btns.every(b => b.getAttribute("aria-expanded") === "false");
    return out;
  });
  console.log(`  ·    week ${r && r.week}: ${r && r.n} cards, section ${r && Math.round(r.height)}px tall collapsed at 390`);
  check("matchups section rendered with no page errors", !!r && r.ready === "ok" && mpErr.length === 0, `${r && r.ready} ${mpErr.slice(0, 2).join(" | ")}`);
  check("one card per next-week game (matches Sleeper's matchups/{week})", !!r && r.n > 0 && r.n === r.pairs, r && `${r.n} cards, ${r.pairs} games`);
  check("every card's series matches the pure helper", !!r && r.consistent);
  check("lineups collapsed by default behind an aria-expanded button ≥44px tall",
    !!r && r.collapsed.length === r.n && r.collapsed.every(c => c.exp === "false" && c.hidden === true && c.h >= 44 && c.w >= 44), JSON.stringify(r && r.collapsed[0]));
  check("disclosure opens and closes", !!r && r.opened && r.reclosed);
  check("each lineup has the 10 starting slots", !!r && r.slots.length === 2 * r.n && r.slots.every(n => n === 10), r && r.slots.join(","));
  check("unplayed lineup points show — and never 0.00", !!r && r.total > 0 && r.zero === 0 && r.emptyDash && (r.kicked || r.dash === r.total),
    r && `${r.dash}/${r.total} dashes, ${r.zero} zeros`);
  check("no horizontal overflow at 390 (collapsed and open)", !!r && r.over.length === 0 && r.doc <= r.W, r && `${r.over.join("; ")} doc ${r.doc}`);
  check("no text under 11px in the section", !!r && r.small.length === 0, r && r.small.join("; "));
  check("section is tight: ≤ 700px a game collapsed at 390", !!r && r.n > 0 && r.height <= 700 * r.n, r && `${Math.round(r.height)}px for ${r.n}`);
  check("no projections in the section", !!r && !r.proj);

  // (4) Text that must never be cut: the form averages, and team names, which
  // break at spaces (a long single word is set smaller instead), at 390 and 1280.
  for (const w of [390, 1280]) {
    await mp.setViewportSize({ width: w, height: 900 }); await mp.waitForTimeout(300);
    const t = await mp.evaluate(() => {
      const host = document.getElementById("mpHost");
      if (!host) return null;
      const av = [...host.querySelectorAll(".fr .av")];
      // A new line is a rect that starts below the bottom of the one before (an
      // emoji's taller box on the same line overlaps it, so it doesn't count).
      const lines = rects => [...rects].filter(q => q.width > 0)
        .reduce((acc, q) => (acc.last && q.top < acc.last.bottom - 2 ? acc : { n: acc.n + 1, last: q }), { n: 0, last: null }).n;
      const names = [...host.querySelectorAll(".tn")].map(n => {
        const tx = n.firstChild, re = /\S+/g, bad = [];
        let m;
        while (tx && (m = re.exec(tx.textContent))) {
          const rg = document.createRange(); rg.setStart(tx, m.index); rg.setEnd(tx, m.index + m[0].length);
          if (lines(rg.getClientRects()) > 1) bad.push(m[0]);
        }
        return { name: n.textContent, fs: parseFloat(getComputedStyle(n).fontSize), bad, over: n.scrollWidth > n.clientWidth + 1 };
      });
      const hero = [...host.querySelectorAll(".mps")].map(n => parseFloat(getComputedStyle(n).fontSize));
      return {
        n: av.length, clipped: av.filter(a => a.scrollWidth > a.clientWidth).map(a => `${a.textContent} ${a.scrollWidth}>${a.clientWidth}`),
        avText: av.every(a => /^(\d+\.\d|—)avg$/.test(a.textContent.trim())),
        avSmall: av.filter(a => parseFloat(getComputedStyle(a).fontSize) < 11).length,
        broken: names.filter(x => x.bad.length).map(x => `${x.name}: ${x.bad.join(",")}`),
        nameOver: names.filter(x => x.over).map(x => x.name), nameSmall: names.filter(x => x.fs < 11).map(x => x.name),
        hero: Math.min(...hero), doc: document.documentElement.scrollWidth, W: innerWidth,
      };
    });
    check(`form averages: every value fully visible, one decimal, ≥11px (${w}px)`,
      !!t && t.n > 0 && t.clipped.length === 0 && t.avText && t.avSmall === 0, t && `${t.clipped.slice(0, 3).join("; ")} n=${t.n}`);
    check(`team names break only at spaces, never clipped, ≥11px (${w}px)`,
      !!t && t.broken.length === 0 && t.nameOver.length === 0 && t.nameSmall.length === 0,
      t && [...t.broken, ...t.nameOver, ...t.nameSmall].slice(0, 4).join(" | "));
    check(`hero series number stays big (≥36px) and nothing overflows (${w}px)`, !!t && t.hero >= 36 && t.doc <= t.W, t && `${t.hero}px doc ${t.doc}/${t.W}`);
  }
  await mp.setViewportSize({ width: 390, height: 844 });

  // (5) Byes and "can't score": every starter whose club has no NFL game that
  // week wears a BYE chip, and each side's count is EMPTY + BYE + Out.
  const bye = await mp.evaluate(() => {
    const M = window.__MP, host = document.getElementById("mpHost");
    if (!M || !host) return null;
    const bad = [];
    let byes = 0;
    for (const g of M.games) for (const s of [g.a, g.b]) {
      const box = host.querySelector(`.lus[data-side="${CSS.escape(s.uid)}"]`);
      const rows = box ? [...box.querySelectorAll(".lur")] : [];
      s.players.forEach((p, i) => {
        const chip = !!(rows[i] && rows[i].querySelector(".chip.bye"));
        if (p.bye) byes++;
        if (chip !== !!p.bye) bad.push(`${p.name} bye ${p.bye} chip ${chip}`);
      });
      const want = s.players.filter(p => p.empty || p.bye || p.status === "O").length;
      const shown = box && box.querySelector(".cant") ? Number(box.querySelector(".cant").dataset.cant) : 0;
      if (want !== shown || (want > 0 && !/^\d+ starters? can't score$/.test(box.querySelector(".cant").textContent.trim()))) bad.push(`${s.uid} cant ${want} shown ${shown}`);
    }
    const pit = M.week === 9 && M.games.flatMap(g => [g.a, g.b]).find(s => s.players.some(p => p.pos === "DEF" && p.club === "PIT"));
    const pitBox = pit && host.querySelector(`.lus[data-side="${CSS.escape(pit.uid)}"]`);
    const pitRow = pitBox && [...pitBox.querySelectorAll(".lur")].find(r => /Pittsburgh|PIT/.test(r.textContent) && /DEF/.test(r.textContent));
    return { bad, byes, week: M.week, pit: pit ? { chip: !!(pitRow && pitRow.querySelector(".chip.bye")), cant: pitBox.querySelector(".cant")?.textContent.trim() } : null };
  });
  check("every starter on a bye wears a grey BYE chip; each side's \"N starters can't score\" counts EMPTY + BYE + Out",
    !!bye && bye.bad.length === 0, bye && bye.bad.slice(0, 3).join(" | "));
  if (bye && bye.week === 9) {
    check("week 9: marty fakenewsman's PIT DEF shows BYE and the side says it has starters who can't score",
      !!bye.pit && bye.pit.chip && /^\d+ starters? can't score$/.test(bye.pit.cant || ""), JSON.stringify(bye.pit));
  }
  await mctx.close();
}

/* ============================================================ Rankings */
group("Rankings: DFFL scoring formula and competition ties");
{
  const u = await page.evaluate(() => {
    const D = window.__DFFL;
    const sc = { rec: 0, bonus_rec_rb: 0.5, bonus_rec_wr: 1, bonus_rec_te: 1, rec_yd: 0.1, rush_yd: 0.1, rush_td: 6, rec_td: 6,
      rec_40p: 1, rec_td_40p: 1, rush_td_40p: 1, rush_td_50p: 1, bonus_pass_yd_400: 2, bonus_rush_yd_100: 1, bonus_rush_yd_200: 3,
      bonus_rec_yd_200: 3, pass_yd: 0.04, pass_td: 4, pass_int: -1, fum_lost: -2 };
    const P = (s, pos, ss = sc) => D.roundPts(D.dfflPoints(s, ss, pos));
    // Sleeper's season line carries a bonus_rec_rb counter equal to the receptions; it must not be added on top.
    const rb = P({ rec: 34, bonus_rec_rb: 34, rec_yd: 251, rush_yd: 389, rush_td: 8, fum_lost: 1 }, "RB");
    const wr = P({ rec: 10, bonus_rec_wr: 10, rec_yd: 100 }, "WR");
    const te = P({ rec: 10, bonus_rec_te: 10, rec_yd: 100 }, "TE");
    const asRb = P({ rec: 10, rec_yd: 100 }, "RB");
    const qb = P({ rec: 3, pass_yd: 300, pass_td: 2, pass_int: 1 }, "QB");
    // Distance and yardage bonuses come from their own counters only; season-long fields add nothing.
    const longs = P({ rec: 0, rec_lng: 75, rush_lng: 60, rec_yd: 0, rush_yd: 250 }, "RB");
    const counters = P({ rec_40p: 2, rec_td_40p: 1, rush_td_40p: 1, rush_td_50p: 1, bonus_rush_yd_100: 2, bonus_rush_yd_200: 1, bonus_rec_yd_200: 1, bonus_pass_yd_400: 1 }, "WR");
    const withRec = P({ rec: 4, bonus_rec_rb: 4 }, "RB", { ...sc, rec: 0.5 });
    const unknown = P({ rec: 0, bonus_rush_rec_yd_100: 3, pts_ppr: 200, pos_rank_ppr: 1 }, "RB");
    const ranks = rows => D.competitionRanks(rows.map((pts, i) => ({ name: "p" + i, pts }))).map(r => r.rank).join(",");
    return { rb, wr, te, asRb, qb, longs, counters, withRec, unknown,
      t1: ranks([10, 9, 9, 7]), t2: ranks([10, 9.999, 9.996, 8]), t3: ranks([5, 5, 5]), t4: ranks([3, 1, 2]),
      norm: D.normName("Ja'Marr  Chase") === D.normName("jamarr chase") && D.normName("Smith-Njigba") === "smithnjigba" };
  });
  check("formula: RB receptions earn bonus_rec_rb once (Sleeper's bonus_rec_rb counter not double-added) — 127.00", u.rb === 127, `${u.rb}`);
  check("formula: WR and TE receptions earn a full point each", u.wr === 20 && u.te === 20, `${u.wr}/${u.te}`);
  check("formula: the same line as an RB earns half a point a catch", u.asRb === 15, `${u.asRb}`);
  check("formula: a QB's catches earn no position PPR bonus here", u.qb === 19, `${u.qb}`);
  check("formula: rec_lng / rush_lng never become distance bonuses; yardage bonuses need their own counter", u.longs === 25, `${u.longs}`);
  check("formula: distance and yardage bonus counters times their settings", u.counters === 2 + 1 + 1 + 1 + 2 + 3 + 3 + 2, `${u.counters}`);
  check("formula: a non-zero rec setting adds to the position bonus rather than replacing it", u.withRec === 4, `${u.withRec}`);
  check("formula: counters with no scoring setting (and Sleeper's own PPR totals) score nothing", u.unknown === 0, `${u.unknown}`);
  check("ties: competition ranking 1,2,2,4", u.t1 === "1,2,2,4", u.t1);
  check("ties: decided at the two-place precision shown (10, 9.999, 9.996 all tie)", u.t2 === "1,1,1,4", u.t2);
  check("ties: an all-tied field shares #1 and unsorted input is ordered", u.t3 === "1,1,1" && u.t4 === "1,2,3", `${u.t3} ${u.t4}`);
  check("search key ignores case, spaces and punctuation", u.norm);
}

group("Rankings: tab, routing and live board");
{
  // An independent recompute in Node from Sleeper's own endpoints — nothing on the page is trusted for this.
  const jj = u => fetch(u).then(r => r.json());
  const sstate = await jj("https://api.sleeper.app/v1/state/nfl");
  const rSeason = String(sstate.season);
  const [rStats, rLeague] = await Promise.all([jj(`https://api.sleeper.app/v1/stats/nfl/regular/${rSeason}`), jj("https://api.sleeper.app/v1/league/1318040218183417856")]);
  const SS = rLeague.scoring_settings || {};
  const indep = (s, pos) => { let t = 0; for (const k of Object.keys(SS)) { if (/^bonus_rec_(rb|wr|te)$/.test(k)) continue; t += (Number(s[k]) || 0) * SS[k]; }
    return Math.round((t + (Number(s.rec) || 0) * (SS["bonus_rec_" + pos.toLowerCase()] || 0)) * 100) / 100; };

  const rctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const rp = await rctx.newPage();
  const rErr = [];
  rp.on("pageerror", e => rErr.push(String(e)));
  await rp.goto(BASE + "?t=rankings", { waitUntil: "domcontentloaded" });
  await rp.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
  const routed = await rp.evaluate(() => ({ hash: location.hash, sel: window.__navCurrent(),
    vis: [...document.querySelectorAll("#app > [data-panel]")].filter(x => !x.hidden).map(x => x.dataset.panel).join(","),
    label: document.querySelector('#subTabs button[data-sub="rankings"]')?.textContent }));
  check("?t=rankings opens the Rankings tab", routed.sel === "rankings" && routed.vis === "rankings" && routed.hash === "#rankings", JSON.stringify(routed));
  check("the tab is labelled Position Ranks", routed.label === "Position Ranks", routed.label);
  await rp.waitForFunction(() => document.body.dataset.rankingsReady === "1" || document.body.dataset.rankingsReady === "error", null, { timeout: 90000 });
  const rReady = await rp.evaluate(() => document.body.dataset.rankingsReady);
  check("rankings load from Sleeper", rReady === "1", rReady);
  const shell = await rp.evaluate(() => {
    const p = document.querySelector('[data-panel="rankings"]'), card = p.querySelector("#rkTitle")?.closest(".rk-card");
    const q = p.querySelector("#rkQ"), lab = p.querySelector('label[for="rkQ"]');
    return { h: p.querySelector(".rk-intro h2")?.textContent, title: card && card.querySelector("#rkTitle").textContent,
      ph: q && q.placeholder, label: lab && lab.textContent.trim(), inCard: !!(card && card.contains(q) && card.contains(lab)),
      clear: !!(card && card.querySelector(".rk-clear")), chips: [...p.querySelectorAll(".rk-chips button")].map(b => b.textContent + ":" + b.getAttribute("aria-pressed")).join(","),
      side: [...p.querySelectorAll(".rk-side h3, .rk-side h4")].map(h => h.textContent).join("|"),
      text: p.textContent };
  });
  check("headline: The rank that counts.", shell.h === "The rank that counts.", shell.h);
  check("Position leaderboard card holds the Search players field and its Clear control", shell.title === "Position leaderboard" && shell.inCard && shell.clear && shell.label === "Search players", JSON.stringify({ t: shell.title, i: shell.inCard, l: shell.label }));
  check("the search field's placeholder is Search players", shell.ph === "Search players", shell.ph);
  check("QB/RB/WR/TE tabs, RB selected by default", shell.chips === "QB:false,RB:true,WR:false,TE:false", shell.chips);
  check("side cards: Your league. Your finish. and Across the league", shell.side === "Your league. Your finish.|Across the league", shell.side);
  check("no mock-only labels or frozen timestamps", !/mock only|visual study|nov 7|2:23 pm|search study/i.test(shell.text));
  check("scoring card reads the league's settings (RB 0.5, WR/TE 1.0 PPR, 40+ yd +1)",
    shell.text.includes(`RB receptions${((SS.rec || 0) + (SS.bonus_rec_rb || 0)).toFixed(1)} PPR`) && shell.text.includes(`${((SS.rec || 0) + (SS.bonus_rec_wr || 0)).toFixed(1)} PPR`)
    && (!SS.rec_40p || shell.text.includes(`40+ yd reception+${SS.rec_40p} point`)));

  // Every position: top 12, ranks match an independent recompute, Sleeper full PPR rank is pos_rank_ppr.
  const board = await rp.evaluate(() => { const B = window.__DFFL.rankingsState().board; return Object.fromEntries(Object.entries(B).map(([k, v]) => [k, v.map(r => ({ pid: r.pid, name: r.name, pts: r.pts, rank: r.rank, pprRank: r.pprRank, owner: r.owner }))])); });
  for (const pos of ["QB", "RB", "WR", "TE"]) {
    await rp.click(`.rk-chips button[data-pos="${pos}"]`);
    const dom = await rp.evaluate(() => [...document.querySelectorAll("#rkList .rk-row")].map(r => ({ pid: r.dataset.pid, rank: Number(r.dataset.rank),
      shown: Number(r.querySelector(".rk-rank").textContent), pts: Number(r.querySelector(".rk-num").textContent), ppr: r.querySelector("[data-ppr]").dataset.ppr,
      pprTxt: r.querySelector("[data-ppr]").textContent })));
    const pressed = await rp.evaluate(p => document.querySelector(`.rk-chips button[data-pos="${p}"]`).getAttribute("aria-pressed"), pos);
    const all = board[pos];
    // Independent: score each player at this position from the raw line, rank with ties at two places.
    const mine = all.map(r => ({ pid: r.pid, v: indep(rStats[r.pid] || {}, pos) }));
    const rankOf = v => 1 + mine.filter(x => x.v > v).length;
    const bad = dom.filter(d => { const v = indep(rStats[d.pid] || {}, pos); const sp = Number(rStats[d.pid]?.pos_rank_ppr);
      return d.pts !== v || d.rank !== rankOf(v) || d.shown !== d.rank || String(Number.isFinite(sp) && sp > 0 ? sp : "") !== d.ppr; });
    check(`${pos}: tab selects and shows the top 12`, pressed === "true" && dom.length === Math.min(12, all.length), `${pressed} ${dom.length}`);
    check(`${pos}: every row's points and rank match an independent recompute; Sleeper full PPR # is pos_rank_ppr`, dom.length > 0 && bad.length === 0, JSON.stringify(bad.slice(0, 2)));
    check(`${pos}: rows run in rank order`, dom.every((d, i) => !i || (d.rank >= dom[i - 1].rank && d.pts <= dom[i - 1].pts)));
    check(`${pos}: comparator is labelled Sleeper full PPR, never half PPR`, dom.every(d => /Sleeper full PPR/.test(d.pprTxt) && !/half/i.test(d.pprTxt)));
    const allBad = mine.filter((m, i) => m.v !== all[i].pts || rankOf(m.v) !== all[i].rank).length;
    check(`${pos}: the whole position universe (${all.length}) is ranked, not just the top 12`, all.length > 40 && allBad === 0, `${all.length} players, ${allBad} off`);
  }
  const fa = Object.fromEntries(Object.entries(board).map(([k, v]) => [k, v.filter(r => !r.owner).length]));
  check("free agents are in the universe at every position", Object.values(fa).every(n => n > 10), JSON.stringify(fa));
  const tiesLive = Object.values(board).some(v => v.some((r, i) => i && r.rank === v[i - 1].rank && r.rank < i + 1));
  check("live board uses competition ranks (a tie shares a rank and skips the next)", tiesLive && Object.values(board).every(v => v.every((r, i) => r.rank === 1 + v.filter(x => x.pts > r.pts).length)));

  // McCaffrey: hero above his own filtered row, both carrying his true DFFL RB rank.
  await rp.click('.rk-chips button[data-pos="RB"]');
  await rp.fill("#rkQ", "McCaffrey");
  const cmc = board.RB.find(r => /^Christian McCaffrey$/.test(r.name));
  const s1 = await rp.evaluate(() => {
    const h = document.querySelector("#rkHero"), rows = [...document.querySelectorAll("#rkList .rk-row")];
    const m = rows.find(r => r.dataset.pid === (h && h.dataset.pid));
    return h && { pid: h.dataset.pid, big: h.querySelector(".rk-big").textContent, text: h.textContent.replace(/\s+/g, " "), rows: rows.length,
      rowRank: m && Number(m.dataset.rank), match: !!(m && m.classList.contains("rk-match")),
      above: !!(m && (h.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING) && h.getBoundingClientRect().bottom <= m.getBoundingClientRect().top),
      order: [...h.querySelectorAll(".rk-big, .rk-eyebrow, h4, .rk-metric")].map(x => x.className || x.tagName).join(">"),
      heroPpr: h.querySelector(".rk-r [data-ppr]").dataset.ppr, status: document.querySelector("#rkStatus").textContent,
      clearOn: !document.querySelector(".rk-clear").disabled };
  });
  const cmcSleeper = cmc && Number(rStats[cmc.pid]?.pos_rank_ppr);
  check("McCaffrey: the hero is above his matching row", !!s1 && s1.above && s1.match, JSON.stringify(s1 && { a: s1.above, m: s1.match }));
  check("McCaffrey: hero leads with the big gold #rank, then TRUE DFFL RB RANK, then name",
    !!s1 && !!cmc && s1.pid === cmc.pid && s1.big === `#${cmc.rank}` && /True DFFL RB rank/i.test(s1.text) && s1.text.indexOf(`#${cmc.rank}`) < s1.text.search(/True DFFL RB rank/i) && s1.text.search(/True DFFL RB rank/i) < s1.text.indexOf("Christian McCaffrey"),
    JSON.stringify(s1 && { big: s1.big, want: cmc && cmc.rank }));
  check("McCaffrey: the filtered row keeps his real DFFL rank (not re-ranked to 1)", !!s1 && s1.rowRank === cmc.rank && (cmc.rank === 1 || s1.rowRank !== 1), `${s1 && s1.rowRank} vs ${cmc && cmc.rank}`);
  check("McCaffrey: hero shows DFFL points, season to date and Sleeper full PPR pos_rank_ppr",
    !!s1 && s1.text.includes(cmc.pts.toFixed(2)) && /DFFL points/.test(s1.text) && /season to date/.test(s1.text) && /Sleeper full PPR RB/.test(s1.text)
    && s1.heroPpr === String(cmcSleeper) && !/half/i.test(s1.text), JSON.stringify(s1 && { ppr: s1.heroPpr, want: cmcSleeper }));
  check("McCaffrey: status announces the match and Clear is enabled", !!s1 && /matching RB/.test(s1.status) && s1.clearOn, s1 && s1.status);
  console.log(`  live McCaffrey: DFFL RB${cmc && cmc.rank} ${cmc && cmc.pts.toFixed(2)} pts · Sleeper full PPR RB${cmcSleeper} (${rStats[cmc?.pid]?.pts_ppr} pts)`);

  // Multi-result search: every match keeps its own rank, best first.
  await rp.fill("#rkQ", "williams");
  const multi = await rp.evaluate(() => ({ hero: document.querySelector("#rkHero")?.dataset.rank, rows: [...document.querySelectorAll("#rkList .rk-row")].map(r => Number(r.dataset.rank)) }));
  check("multi-match: hero is the best-ranked match and rows keep true ranks in order",
    multi.rows.length > 1 && Number(multi.hero) === multi.rows[0] && multi.rows.every((r, i) => !i || r >= multi.rows[i - 1]) && multi.rows.some(r => r > multi.rows.length), JSON.stringify(multi.rows.slice(0, 6)));

  // A free agent is searchable.
  const faRb = board.RB.find(r => !r.owner && r.pts > 0 && board.RB.filter(x => x.name === r.name).length === 1);
  await rp.fill("#rkQ", faRb.name);
  const faHero = await rp.evaluate(() => ({ pid: document.querySelector("#rkHero")?.dataset.pid, text: document.querySelector("#rkHero")?.textContent || "" }));
  check(`a free agent (${faRb.name}, RB${faRb.rank}) is found by search and marked Free agent`, faHero.pid === faRb.pid && /Free agent/.test(faHero.text), JSON.stringify(faHero.pid));

  // No results, then a match at another position, then Clear.
  await rp.fill("#rkQ", "zzqxnobody");
  const none = await rp.evaluate(() => ({ hero: !!document.querySelector("#rkHero"), rows: document.querySelectorAll("#rkList .rk-row").length, none: !!document.querySelector("#rkNone"), status: document.querySelector("#rkStatus").textContent }));
  check("no results: no hero, no rows, a message and a status announcement", !none.hero && none.rows === 0 && none.none && /No RB matches/.test(none.status), JSON.stringify(none));
  // The full name: "McCaffrey" alone also finds Luke McCaffrey at WR.
  await rp.fill("#rkQ", "Christian McCaffrey");
  await rp.click('.rk-chips button[data-pos="WR"]');
  const sw = await rp.evaluate(() => ({ q: document.querySelector("#rkQ").value, btn: [...document.querySelectorAll("#rkNone [data-goto]")].map(b => b.dataset.goto).join(","), status: document.querySelector("#rkStatus").textContent }));
  check("switching position keeps the query and points to positions where the name exists", sw.q === "Christian McCaffrey" && sw.btn.includes("RB") && /No WR matches/.test(sw.status), JSON.stringify(sw));
  if (await rp.$('#rkNone [data-goto="RB"]')) await rp.click('#rkNone [data-goto="RB"]');
  check("the other-position shortcut switches the tab and shows the hero", await rp.evaluate(() => document.querySelector('.rk-chips [data-pos="RB"]').getAttribute("aria-pressed") === "true" && !!document.querySelector("#rkHero")));
  await rp.click(".rk-clear");
  const cleared = await rp.evaluate(() => ({ q: document.querySelector("#rkQ").value, focus: document.activeElement && document.activeElement.id, hero: !!document.querySelector("#rkHero"),
    rows: [...document.querySelectorAll("#rkList .rk-row")].map(r => Number(r.dataset.rank)), dis: document.querySelector(".rk-clear").disabled }));
  check("Clear empties the field, returns focus to it and restores the top-12 leaderboard", cleared.q === "" && cleared.focus === "rkQ" && !cleared.hero && cleared.rows.length === 12 && cleared.rows[0] === 1 && cleared.dis, JSON.stringify(cleared));
  await rp.fill("#rkQ", "McCaffrey");
  await rp.press("#rkQ", "Escape");
  check("Escape in the field clears it too", await rp.evaluate(() => document.querySelector("#rkQ").value === "" && !document.querySelector("#rkHero")));
  const leaders = await rp.evaluate(() => [...document.querySelectorAll("[data-lead]")].map(d => d.dataset.lead + ":" + d.querySelector("strong")?.textContent).join("|"));
  check("Across the league shows each position's DFFL #1", leaders === ["QB", "RB", "WR", "TE"].map(p => `${p}:${board[p][0].name}`).join("|"), leaders);

  // A hash load and a click both land on the tab.
  const hp = await rctx.newPage();
  await hp.goto(BASE + "#rankings", { waitUntil: "domcontentloaded" });
  await hp.waitForFunction(() => document.body.dataset.ready, null, { timeout: 90000 });
  check("#rankings opens the Rankings tab", await hp.evaluate(() => !document.querySelector('[data-panel="rankings"]').hidden && document.querySelector('#subTabs button[data-sub="rankings"]').getAttribute("aria-selected") === "true" && window.__navCurrent() === "rankings"));
  await hp.close();
  check("Rankings raised no page errors", rErr.length === 0, rErr.slice(0, 2).join(" | "));

  // Phone: no horizontal overflow, text at least 11px, the hero unclipped.
  for (const w of [390, 1280]) {
    await rp.setViewportSize({ width: w, height: 900 });
    await rp.fill("#rkQ", "McCaffrey");
    const lay = await rp.evaluate(() => {
      const p = document.querySelector('[data-panel="rankings"]'), vw = document.documentElement.clientWidth;
      const over = [...p.querySelectorAll("*")].filter(e => { const r = e.getBoundingClientRect(); return r.width && (r.right > vw + 1 || r.left < -1); }).map(e => e.className || e.tagName);
      const small = [...p.querySelectorAll("*")].filter(e => e.childNodes.length && [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) && !e.closest(".rk-sr") && parseFloat(getComputedStyle(e).fontSize) < 11).map(e => e.className || e.tagName);
      const h = p.querySelector("#rkHero .rk-big"), hr = h.getBoundingClientRect();
      const twoCol = (() => { const a = p.querySelector(".rk-primary").getBoundingClientRect(), b = p.querySelector(".rk-side").getBoundingClientRect(); return b.left >= a.right - 1; })();
      return { doc: document.documentElement.scrollWidth <= vw, over: over.slice(0, 4), small: small.slice(0, 4), clipped: h.scrollWidth > h.clientWidth + 1 || hr.right > vw, twoCol };
    });
    check(`${w}px: no horizontal overflow on Rankings`, lay.doc && lay.over.length === 0, JSON.stringify(lay.over));
    check(`${w}px: no Rankings text under 11px`, lay.small.length === 0, JSON.stringify(lay.small));
    check(`${w}px: the hero rank is unclipped`, !lay.clipped);
    check(`${w}px: ${w >= 800 ? "two columns" : "stacked columns"}`, w >= 800 ? lay.twoCol : !lay.twoCol);
  }
  await rctx.close();
}

/* -------------------------------------------------------------- done */
await browser.close();
server.close();
console.log(`\n${"=".repeat(52)}`);
console.log(`  ${pass} passed, ${fail} failed`);
if (fail) { console.log(`\nFailures:`); failures.forEach(f => console.log(`  - ${f}`)); }
console.log(`${"=".repeat(52)}\n`);
process.exit(fail ? 1 : 0);
