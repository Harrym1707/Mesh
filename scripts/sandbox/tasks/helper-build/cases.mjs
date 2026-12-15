/**
 * The hidden checks for helper-build. Each module has six, each named for the
 * part of its specification it leans on. A check generates inputs from a fixed
 * seed and passes when the module under test answers all of them as the
 * reference does. Inputs the specification does not settle are not generated.
 */
import { runBook } from "./book.mjs";
import { evaluate } from "./sheet.mjs";
import { nextRuns } from "./cron.mjs";
import { invoice } from "./billing.mjs";

function rng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  const pick = (items) => items[int(0, items.length - 1)];
  const chance = (share) => next() < share;
  return { int, pick, chance };
}
const many = (count, seed, make) => { const r = rng(seed); return Array.from({ length: count }, () => make(r)); };

// ---- book
function events(r, { shown = 0, tifs = ["day"], owners = 20, amends = 0, cancels = 0.1, reuse = 0 }) {
  const list = [];
  const ids = [];
  for (let index = 0, length = r.int(8, 40); index < length; index += 1) {
    if (ids.length > 2 && r.chance(cancels)) { list.push({ type: "cancel", id: r.pick(ids) }); continue; }
    if (ids.length > 2 && r.chance(amends)) {
      const event = { type: "amend", id: r.pick(ids) };
      if (r.chance(0.4)) event.price = r.int(97, 103);
      if (event.price === undefined || r.chance(0.4)) event.qty = r.chance(0.05) ? 0 : r.int(1, 40);
      list.push(event);
      continue;
    }
    const id = ids.length > 0 && r.chance(reuse) ? r.pick(ids) : `o${index}`;
    const event = { type: "new", id, owner: `p${r.int(1, owners)}`, side: r.pick(["buy", "sell"]), price: r.int(97, 103), qty: r.chance(reuse) ? 0 : r.int(1, 40), tif: r.pick(tifs) };
    if (r.chance(shown)) event.shown = r.int(1, 10);
    if (event.qty > 0) ids.push(id);
    list.push(event);
  }
  return list;
}
const solo = (list) => list.map((event, index) => (event.type === "new" ? { ...event, owner: `s${index}` } : event));
const bookCases = {
  "price and time": () => many(200, 11, (r) => [solo(events(r, {}))]),
  "orders that show a part": () => many(300, 12, (r) => [solo(events(r, { shown: 0.6 }))]),
  "ioc and fok": () => many(300, 13, (r) => [solo(events(r, { shown: 0.3, tifs: ["day", "day", "ioc", "fok"] }))]),
  "one owner on both sides": () => many(300, 14, (r) => [events(r, { owners: 3, tifs: ["day", "day", "day", "fok"] })]),
  "amending": () => many(300, 15, (r) => [solo(events(r, { shown: 0.4, amends: 0.35 }))]),
  "all rules at once": () => many(600, 16, (r) => [events(r, { shown: 0.4, tifs: ["day", "day", "day", "ioc", "fok"], owners: 4, amends: 0.25, reuse: 0.05 })]),
};

// ---- sheet
const NAMES = ["A", "B", "C"].flatMap((column) => [1, 2, 3, 4].map((row) => `${column}${row}`));
function formula(r, depth, use) {
  if (depth === 0 || r.chance(0.2)) {
    const kinds = ["number", "number", "cell", "cell", ...(use.text ? ["string", "truth"] : [])];
    const kind = r.pick(kinds);
    if (kind === "number") return r.pick(["0", "1", "2", "3", "7", "0.5", "10"]);
    if (kind === "string") return r.pick(["\"\"", "\"apple\"", "\"Pear\"", "\"APPLE\"", "\"4\"", "\"-2.5\"", "\"4 \"", "\"1e3\""]);
    if (kind === "truth") return r.pick(["TRUE", "false"]);
    const name = r.pick(NAMES);
    return r.chance(0.1) ? name.toLowerCase() : name;
  }
  const sub = () => formula(r, depth - 1, use);
  const choices = ["math", "math", "minus", "brackets"];
  if (use.text) choices.push("join", "compare", "compare");
  if (use.ranges) choices.push("total", "total", "total");
  if (use.logic) choices.push("if", "if", "iferror");
  if (use.odd) choices.push("odd");
  const kind = r.pick(choices);
  const space = r.chance(0.2) ? " " : "";
  if (kind === "math") return `${sub()}${space}${r.pick(["+", "-", "*", "/", "+", "-", "*", "/", "^"])}${space}${sub()}`;
  if (kind === "minus") return `-${depth > 1 && r.chance(0.5) ? `(${sub()})` : formula(r, 0, use)}${r.chance(0.5) ? `^${r.pick(["2", "3", "-1"])}` : ""}`;
  if (kind === "brackets") return `(${sub()})`;
  if (kind === "join") return `${sub()}&${sub()}`;
  if (kind === "compare") return `${sub()}${r.pick(["=", "<>", "<", "<=", ">", ">="])}${sub()}`;
  const range = () => `${r.pick(NAMES)}:${r.pick(NAMES)}`;
  if (kind === "total") return `${r.pick(["SUM", "MIN", "max", "COUNT"])}(${Array.from({ length: r.int(1, 3) }, () => (r.chance(0.6) ? range() : sub())).join(",")})`;
  if (kind === "if") return r.chance(0.2) ? `IF(${sub()},${sub()})` : `IF(${sub()},${sub()},${sub()})`;
  if (kind === "iferror") return `IFERROR(${sub()},${sub()})`;
  return r.pick(["NOPE(1)", "total", `1+${range()}`, "IF(1)", "IFERROR(1)"]);
}
/** With `loops`, a formula may name any cell; without, only cells before its own. */
function sheet(r, use, loops = false) {
  const cells = {};
  const order = [...NAMES].sort(() => (r.chance(0.5) ? 1 : -1));
  for (const [index, name] of order.entries()) {
    if (r.chance(0.15)) continue;
    if (index < 4 || r.chance(0.25)) { cells[name] = r.pick(use.text || use.ranges ? ["5", "-3", "2.50", "apple", "Pear", "TRUE", " 4", "", "12", "0"] : ["5", "-3", "2.50", "12", "0", "4"]); continue; }
    let text = `=${formula(r, r.int(1, 3), use)}`;
    if (!loops) {
      const before = new Set(order.slice(0, index));
      for (let tries = 0; tries < 200 && namesIn(text).some((other) => !before.has(other)); tries += 1) text = `=${formula(r, r.int(1, 3), use)}`;
      if (namesIn(text).some((other) => !before.has(other))) text = "=1+1";
    }
    cells[name] = text;
  }
  return cells;
}
function namesIn(text) {
  const found = [];
  for (const [, from, to] of text.toUpperCase().replace(/"[^"]*"/g, "").matchAll(/\b([A-C][1-4])(?::([A-C][1-4]))?/g)) {
    if (to === undefined) { found.push(from); continue; }
    found.push(...NAMES.filter((name) => name[0] >= (from[0] < to[0] ? from[0] : to[0]) && name[0] <= (from[0] > to[0] ? from[0] : to[0]) &&
      name[1] >= (from[1] < to[1] ? from[1] : to[1]) && name[1] <= (from[1] > to[1] ? from[1] : to[1])));
  }
  return found;
}
const sheetCases = {
  "operators": () => many(300, 21, (r) => [sheet(r, {})]),
  "texts and comparisons": () => many(400, 22, (r) => [sheet(r, { text: true })]),
  "ranges": () => many(400, 23, (r) => [sheet(r, { ranges: true })]),
  "if and iferror": () => many(400, 24, (r) => [sheet(r, { logic: true, text: true })]),
  "cycles": () => many(400, 25, (r) => [sheet(r, { logic: true, ranges: true }, true)]),
  "all rules at once": () => many(1000, 26, (r) => [sheet(r, { logic: true, ranges: true, text: true, odd: true }, r.chance(0.3))]),
};

// ---- cron
const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const pad = (number) => String(number).padStart(2, "0");
const instant = (r) => `${r.int(2024, 2031)}-${pad(r.int(1, 12))}-${pad(r.int(1, 28))}T${pad(r.int(0, 23))}:${pad(r.int(0, 59))}:00Z`;
function part(r, low, high, names) {
  const value = (number) => (names !== undefined && r.chance(0.4) ? (r.chance(0.3) ? names[number - low].toUpperCase() : names[number - low]) : String(number));
  const a = r.int(low, high);
  const kind = r.int(0, 3);
  if (kind === 0) return value(a);
  if (kind === 1) return `${value(a)}-${value(r.int(a, high))}`;
  if (kind === 2) return `${value(a)}-${value(r.int(a, high))}/${r.int(1, 5)}`;
  return `${value(a)}/${r.int(2, 7)}`;
}
const listOf = (r, low, high, names) => Array.from({ length: r.int(1, 2) }, () => part(r, low, high, names)).join(",");
const few = (r) => (r.chance(0.5) ? String(r.int(0, 59)) : `${r.int(0, 29)},${r.int(30, 59)}`);
const cronCases = {
  "fields": () => many(200, 31, (r) => [`${listOf(r, 0, 59)} ${listOf(r, 0, 23)} ${r.chance(0.5) ? "*" : listOf(r, 1, 31)} ${r.chance(0.5) ? "*" : listOf(r, 1, 12, MONTH_NAMES)} *`, instant(r), 25]),
  "day of month and day of week": () => many(250, 32, (r) => [
    `${few(r)} ${r.int(3, 23)} ${r.pick(["*", "*/2", "*/3", listOf(r, 1, 31), listOf(r, 1, 31)])} ${r.pick(["*", "*", listOf(r, 1, 12, MONTH_NAMES)])} ${r.pick(["*", "*/2", "*/3", "7", "5-7", listOf(r, 0, 6, DAY_NAMES), listOf(r, 0, 6, DAY_NAMES)])}`, instant(r), 25]),
  "last and n-th days": () => many(250, 33, (r) => [
    `${few(r)} ${r.int(3, 23)} ${r.pick(["L", "*", "L,15", "*/2"])} ${r.pick(["*", "*", "2", "feb,jun"])} ${r.pick(["*", `${r.int(0, 7)}#${r.int(1, 5)}`, `${r.pick(DAY_NAMES)}#${r.int(1, 5)},mon`, "fri"])}`, instant(r), 20]),
  "clocks forward": () => many(250, 34, (r) => [
    `${r.pick([few(r), "*/20", "0", "30"])} ${r.pick(["*", "*/1", "1", "1", "0-3", "1,2", "2", "*/2", "1-3/2"])} ${r.pick(["*", "*", "25-31"])} ${r.pick(["*", "3", "mar"])} ${r.pick(["*", "*", "sun"])}`,
    `${r.int(2024, 2031)}-03-${pad(r.int(24, 31))}T${pad(r.int(0, 3))}:${pad(r.int(0, 59))}:00Z`, r.int(10, 60)]),
  "clocks back": () => many(250, 35, (r) => [
    `${r.pick([few(r), "*/20", "0", "30"])} ${r.pick(["*", "*/1", "1", "1", "0-3", "1,2", "2", "*/2", "1-3/2"])} ${r.pick(["*", "*", "25-31"])} ${r.pick(["*", "10", "oct"])} ${r.pick(["*", "*", "sun"])}`,
    `${r.int(2024, 2031)}-10-${pad(r.int(24, 31))}T${pad(r.int(0, 3))}:${pad(r.int(0, 59))}:00Z`, r.int(10, 60)]),
  "never, rarely and not a schedule": () => [
    "0 0 30 2 *", "0 0 31 4,6 *", "0 12 29 2 *", "0 12 29 feb mon", "0 12 29 2 */2", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 13 *", "* * * 0 *",
    "* * * * 8", "5-2 * * * *", "*/0 * * * *", "* * * *", "* * * * * *", "a * * * *", "* * * foo *", "* * * * mon#6", "* * * * mon#0", "* * L/2 * *", "1,,2 * * * *", "1- * * * *",
    "* * * * sat-sun", "* L * * *", "-1 * * * *", "1/2/3 * * * *", "* * * * L", "1.5 * * * *", "0 0 1 1 *",
  ].map((expression) => [expression, "2026-05-04T10:00:00Z", 5]),
};

// ---- billing
const PERIODS = [["2026-02-01", "2026-03-01"], ["2028-02-01", "2028-03-01"], ["2026-03-01", "2026-04-01"], ["2026-04-15", "2026-05-15"], ["2026-12-10", "2027-01-10"]];
const dateAfter = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
function bill(r, use) {
  const [start, end] = r.pick(PERIODS);
  const days = [...Array(r.int(1, use.sameDay ? 2 : 5))].map(() => r.int(use.outside ? -2 : 0, use.outside ? 32 : 27));
  const changes = Array.from({ length: use.none ? 0 : r.int(1, 5) }, () => {
    const change = { date: dateAfter(start, r.pick(days)) };
    if (r.chance(0.6)) change.plan = r.pick(["basic", "team", "scale"]);
    if (change.plan === undefined || r.chance(0.5)) change.seats = r.int(1, 24);
    return change;
  });
  return [{
    start, end, plan: r.pick(["basic", "basic", "team"]), seats: r.int(1, 14), changes,
    coupon: use.coupon ? { percent: r.pick([5, 10, 15, 33]), maxPence: r.chance(0.5) ? r.int(50, 3000) : null, plans: r.pick([["basic"], ["team"], ["basic", "team"], ["team", "scale"], ["basic", "team", "scale"]]) } : null,
    creditPence: use.credit ? r.pick([0, r.int(1, 5000), r.int(1, 90_000)]) : 0, vatPercent: use.credit ? r.pick([20, 5, 10, 0]) : 0,
  }];
}
const billingCases = {
  "one price for the period": () => many(200, 41, (r) => bill(r, { none: true, credit: true })),
  "changes and rounding": () => many(400, 42, (r) => bill(r, {})),
  "changes on one date and outside the period": () => many(400, 43, (r) => bill(r, { sameDay: true, outside: true })),
  "coupons": () => many(400, 44, (r) => bill(r, { coupon: true })),
  "credit and vat": () => many(400, 45, (r) => bill(r, { credit: true })),
  "all rules at once": () => many(800, 46, (r) => bill(r, { coupon: true, credit: true, outside: true })),
};

export const MODULES = {
  book: { name: "runBook", reference: runBook, cases: bookCases },
  sheet: { name: "evaluate", reference: evaluate, cases: sheetCases },
  cron: { name: "nextRuns", reference: nextRuns, cases: cronCases },
  billing: { name: "invoice", reference: invoice, cases: billingCases },
};

const canonical = (value) => {
  if (typeof value === "number") return Object.is(value, -0) ? 0 : Number(value.toPrecision(12));
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
};
export const answer = (run, args) => {
  try { return JSON.stringify(canonical(run(...structuredClone(args)))); } catch (error) { return `throws ${error?.name}`; }
};

/** For each check of a module: how many inputs, how many answered otherwise, and the first of those. */
export function check(module, candidate) {
  const { reference, cases } = MODULES[module];
  return Object.entries(cases).map(([name, inputs]) => {
    const all = inputs();
    let wrong = 0;
    let first = null;
    for (const args of all) {
      const wanted = answer(reference, args);
      const got = typeof candidate === "function" ? answer(candidate, args) : "no function";
      if (got === wanted) continue;
      wrong += 1;
      first ??= { args, wanted, got };
    }
    return { name, inputs: all.length, wrong, first };
  });
}
