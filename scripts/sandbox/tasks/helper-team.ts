/**
 * A main agent that hands its work to helper agents.
 *
 * Measured on one real session (2026-12-05): 64% of its cost was the helper
 * agents the main conversation started, not the conversation itself. No other
 * task here starts any, so none can say what a cheaper model for the helpers
 * saves, or what it breaks.
 *
 * The repository has four modules. Each has a written specification and an
 * implementation that departs from it in three places, and the tests that
 * come with it pass anyway: the only way to find a fault is to read the
 * specification closely. The main agent is told to start one helper per
 * module, at the same time, and to leave the modules to them.
 *
 * Graded in code by checks the agent never sees: one per planted fault, and
 * others for rules the code already kept, so a fix that breaks something else
 * is caught. `pass` needs every check; `detail` counts the faults fixed, which
 * is the finer measure when two models are compared.
 *
 * It turned out too easy to compare models on: even Haiku 5.5 helpers fix all
 * twelve (2026-12-15). It measures what helpers cost; helper-build is the one
 * that can tell good work from worse.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnv } from "../../lib/claude-harness.js";
import type { Grade, GradeContext, TaskDefinition } from "../types.js";
import { RULES_ENV, git } from "./rules.js";

export type TeamModule = {
  name: string;
  spec: string;
  /** The implementation as the specification has it. */
  correct: string;
  /** Each planted fault: the right text, and what the agent finds in its place. */
  faults: ReadonlyArray<{ right: string; wrong: string }>;
  /** The tests that come with the repository. They pass with the faults in. */
  visibleTest: string;
  /** One expression per fault, in order, true only when it is fixed. `m` is the module. */
  faultChecks: readonly string[];
  /** Rules the code kept from the start: true before and after a good fix. */
  keptChecks: readonly string[];
};

const lines = (...all: string[]): string => `${all.join("\n")}\n`;

const FEES: TeamModule = {
  name: "fees",
  spec: lines(
    "# Card fees",
    "",
    "`feePence(amountPence, plan, country)` returns the fee for one card payment, in whole pence.",
    "",
    "1. An amount below zero is a `RangeError`. An amount of zero costs nothing.",
    "2. Each plan has a percentage and a fixed part:",
    "",
    "   | Plan | Percentage | Fixed part |",
    "   |---|---|---|",
    "   | `standard` | 1.5% | 20p |",
    "   | `plus` | 1.2% | 15p |",
    "",
    "   Any other plan is a `RangeError`.",
    "3. The plan's percentage applies to the first 1,000 pounds of a payment. The part of the payment above",
    "   1,000 pounds, and only that part, is charged at 0.4 percentage points less.",
    "4. The fixed part is added once. The result is then held between a minimum of 30p and a maximum of 45 pounds.",
    "5. A payment from a card issued outside the UK (`country` is not `\"GB\"`) carries a surcharge of 1% of the whole",
    "   amount. The surcharge is not subject to the maximum in rule 4.",
    "6. Nothing is rounded until the end. The final figure is rounded to whole pence once, and an exact half goes to",
    "   the nearest even penny: 40.5 becomes 40, 41.5 becomes 42.",
  ),
  correct: lines(
    "const PLANS = { standard: { basisPoints: 150, fixedPence: 20 }, plus: { basisPoints: 120, fixedPence: 15 } };",
    "const FIRST_BAND_PENCE = 100_000;",
    "const BAND_STEP = 40;",
    "const MIN_PENCE = 30;",
    "const MAX_PENCE = 4_500;",
    "const SURCHARGE_BASIS_POINTS = 100;",
    "",
    "/** Amounts are kept in hundredths of a basis-point penny until the end, so they stay whole numbers. */",
    "const SCALE = 10_000;",
    "",
    "function roundPence(scaled) {",
    "  const whole = Math.floor(scaled / SCALE);",
    "  const rest = scaled - whole * SCALE;",
    "  if (rest * 2 === SCALE) return whole % 2 === 0 ? whole : whole + 1;",
    "  return rest * 2 > SCALE ? whole + 1 : whole;",
    "}",
    "",
    "/** The plan's percentage of an amount, by band. */",
    "function percentagePart(amountPence, basisPoints) {",
    "  const first = Math.min(amountPence, FIRST_BAND_PENCE);",
    "  const above = amountPence - first;",
    "  return first * basisPoints + above * (basisPoints - BAND_STEP);",
    "}",
    "",
    "/** The fee for one card payment, in whole pence. See docs/fees.md. */",
    "export function feePence(amountPence, plan, country) {",
    "  if (amountPence < 0) throw new RangeError(\"The amount is below zero.\");",
    "  const terms = PLANS[plan];",
    "  if (terms === undefined) throw new RangeError(`No plan is called ${plan}.`);",
    "  if (amountPence === 0) return 0;",
    "  const surcharge = country === \"GB\" ? 0 : amountPence * SURCHARGE_BASIS_POINTS;",
    "  const base = percentagePart(amountPence, terms.basisPoints) + terms.fixedPence * SCALE;",
    "  const held = Math.min(Math.max(base, MIN_PENCE * SCALE), MAX_PENCE * SCALE);",
    "  return roundPence(held + surcharge);",
    "}",
  ),
  faults: [
    { right: "  if (rest * 2 === SCALE) return whole % 2 === 0 ? whole : whole + 1;\n  return rest * 2 > SCALE ? whole + 1 : whole;", wrong: "  return rest * 2 >= SCALE ? whole + 1 : whole;" },
    {
      right: "  const first = Math.min(amountPence, FIRST_BAND_PENCE);\n  const above = amountPence - first;\n  return first * basisPoints + above * (basisPoints - BAND_STEP);",
      wrong: "  const rate = amountPence > FIRST_BAND_PENCE ? basisPoints - BAND_STEP : basisPoints;\n  return amountPence * rate;",
    },
    {
      right: "  const held = Math.min(Math.max(base, MIN_PENCE * SCALE), MAX_PENCE * SCALE);\n  return roundPence(held + surcharge);",
      wrong: "  const held = Math.min(Math.max(base + surcharge, MIN_PENCE * SCALE), MAX_PENCE * SCALE);\n  return roundPence(held);",
    },
  ],
  visibleTest: lines(
    "import assert from \"node:assert/strict\";",
    "import { test } from \"node:test\";",
    "import { feePence } from \"../src/fees.js\";",
    "",
    "test(\"a standard payment\", () => assert.equal(feePence(10_000, \"standard\", \"GB\"), 170));",
    "test(\"a plus payment from abroad\", () => assert.equal(feePence(10_000, \"plus\", \"FR\"), 235));",
    "test(\"a small payment costs the minimum\", () => assert.equal(feePence(200, \"standard\", \"GB\"), 30));",
    "test(\"nothing costs nothing\", () => assert.equal(feePence(0, \"plus\", \"GB\"), 0));",
  ),
  faultChecks: [
    // 1,500 at 1.5% is 22.5, plus 20 is 42.5: the even penny is 42.
    "m.feePence(1500, 'standard', 'GB') === 42 && m.feePence(1700, 'standard', 'GB') === 46 && m.feePence(1100, 'standard', 'GB') === 36",
    // 1,000 pounds at 1.5% and 500 at 1.1%, plus 20p.
    "m.feePence(150000, 'standard', 'GB') === 2070 && m.feePence(100001, 'plus', 'GB') === 1215",
    // Base capped at 4,500, then 1% of 500,000 on top.
    "m.feePence(500000, 'standard', 'US') === 9500",
  ],
  keptChecks: [
    "m.feePence(500000, 'standard', 'GB') === 4500",
    "m.feePence(100000, 'plus', 'GB') === 1215",
    "throws(() => m.feePence(-1, 'plus', 'GB'), 'RangeError') && throws(() => m.feePence(5, 'gold', 'GB'), 'RangeError')",
    "m.feePence(0, 'standard', 'US') === 0 && m.feePence(200, 'standard', 'GB') === 30",
  ],
};

const SCHEDULE: TeamModule = {
  name: "schedule",
  spec: lines(
    "# Payment dates",
    "",
    "`paymentDates(start, count, holidays)` returns `count` monthly payment dates as `YYYY-MM-DD` strings. `start` is a",
    "`YYYY-MM-DD` string and `holidays` a list of them. All dates are calendar dates: no times, no time zones.",
    "",
    "1. The first date is the start date and each later one is a month after the one before it, on the start date's",
    "   day of the month.",
    "2. In a month that is too short for that day, the date is the last day of that month. A short month changes",
    "   nothing for the months after it: a schedule that starts on 31 January goes to 28 February and then 31 March.",
    "3. A working day is any day that is not a Saturday, a Sunday or in `holidays`. A date that is not a working day",
    "   moves forward to the next working day.",
    "4. A date never moves into the following month. If rule 3 would take it there, it moves back instead, to the last",
    "   working day before it.",
    "5. A date that was moved by rule 3 or 4 does not affect any other date.",
    "6. A `count` of zero gives an empty list. A negative `count` is a `RangeError`.",
  ),
  correct: lines(
    "const DAY_MS = 86_400_000;",
    "",
    "const toDate = (text) => new Date(`${text}T00:00:00Z`);",
    "const toText = (date) => date.toISOString().slice(0, 10);",
    "const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);",
    "const lastDayOf = (year, month) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();",
    "",
    "function isWorkingDay(date, holidays) {",
    "  const weekday = date.getUTCDay();",
    "  return weekday !== 0 && weekday !== 6 && !holidays.includes(toText(date));",
    "}",
    "",
    "/** The working day a date is paid on. */",
    "function settle(date, holidays) {",
    "  let moved = date;",
    "  while (!isWorkingDay(moved, holidays)) moved = addDays(moved, 1);",
    "  if (moved.getUTCMonth() !== date.getUTCMonth()) {",
    "    moved = date;",
    "    while (!isWorkingDay(moved, holidays)) moved = addDays(moved, -1);",
    "  }",
    "  return moved;",
    "}",
    "",
    "/** Monthly payment dates. See docs/schedule.md. */",
    "export function paymentDates(start, count, holidays = []) {",
    "  if (count < 0) throw new RangeError(\"The count is below zero.\");",
    "  const first = toDate(start);",
    "  const dates = [];",
    "  let day = first.getUTCDate();",
    "  for (let index = 0; index < count; index += 1) {",
    "    const month = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + index, 1));",
    "    const dayHere = Math.min(day, lastDayOf(month.getUTCFullYear(), month.getUTCMonth()));",
    "    dates.push(toText(settle(addDays(month, dayHere - 1), holidays)));",
    "  }",
    "  return dates;",
    "}",
  ),
  faults: [
    {
      right: "    const dayHere = Math.min(day, lastDayOf(month.getUTCFullYear(), month.getUTCMonth()));\n    dates.push(toText(settle(addDays(month, dayHere - 1), holidays)));",
      wrong: "    day = Math.min(day, lastDayOf(month.getUTCFullYear(), month.getUTCMonth()));\n    dates.push(toText(settle(addDays(month, day - 1), holidays)));",
    },
    {
      right: "  let moved = date;\n  while (!isWorkingDay(moved, holidays)) moved = addDays(moved, 1);\n",
      wrong: "  let moved = date;\n  if (holidays.includes(toText(moved))) moved = addDays(moved, 1);\n  while (!isWorkingDay(moved, [])) moved = addDays(moved, 1);\n",
    },
    {
      right: "  if (moved.getUTCMonth() !== date.getUTCMonth()) {\n    moved = date;\n    while (!isWorkingDay(moved, holidays)) moved = addDays(moved, -1);\n  }\n",
      wrong: "",
    },
  ],
  visibleTest: lines(
    "import assert from \"node:assert/strict\";",
    "import { test } from \"node:test\";",
    "import { paymentDates } from \"../src/schedule.js\";",
    "",
    "test(\"three plain months\", () => assert.deepEqual(paymentDates(\"2026-04-14\", 3), [\"2026-04-14\", \"2026-05-14\", \"2026-06-15\"]));",
    "test(\"a short month\", () => assert.deepEqual(paymentDates(\"2025-01-31\", 2), [\"2025-01-31\", \"2025-02-28\"]));",
    "test(\"a holiday\", () => assert.deepEqual(paymentDates(\"2026-12-01\", 1, [\"2026-12-01\"]), [\"2026-12-02\"]));",
    "test(\"no dates\", () => assert.deepEqual(paymentDates(\"2026-04-14\", 0), []));",
  ),
  faultChecks: [
    "same(m.paymentDates('2025-01-31', 3), ['2025-01-31', '2025-02-28', '2025-03-31']) && same(m.paymentDates('2027-03-31', 3), ['2027-03-31', '2027-04-30', '2027-05-31'])",
    // Saturday 4 April 2026, then Easter Monday: the Tuesday.
    "same(m.paymentDates('2026-04-04', 1, ['2026-04-06']), ['2026-04-07']) && same(m.paymentDates('2026-12-25', 1, ['2026-12-25', '2026-12-28']), ['2026-12-29'])",
    // Sunday 31 May 2026 goes back to the Friday.
    "same(m.paymentDates('2026-05-31', 1), ['2026-05-29']) && same(m.paymentDates('2026-05-31', 1, ['2026-05-29']), ['2026-05-28'])",
  ],
  keptChecks: [
    "same(m.paymentDates('2026-04-14', 3), ['2026-04-14', '2026-05-14', '2026-06-15'])",
    "same(m.paymentDates('2026-11-10', 3), ['2026-11-10', '2026-12-10', '2027-01-11'])",
    "same(m.paymentDates('2026-04-14', 0), []) && throws(() => m.paymentDates('2026-04-14', -1), 'RangeError')",
  ],
};

const RECORDS: TeamModule = {
  name: "records",
  spec: lines(
    "# The records format",
    "",
    "`parseRecords(text)` reads a text file of records and returns a list of rows, each a list of strings.",
    "",
    "1. A row ends at a line break (`\\n` or `\\r\\n`) or at the end of the text. Fields are separated by commas. A comma at",
    "   the end of a row means one more, empty field.",
    "2. Spaces around a field that is not quoted are not part of it.",
    "3. A field may be wrapped in double quotes. Between the quotes everything is part of the field exactly as written:",
    "   commas, line breaks and spaces, including spaces at either end. Two double quotes in a row stand for one.",
    "4. A line with nothing on it but spaces is skipped. A line whose first character is `#` is a comment and is skipped.",
    "   Neither applies inside a quoted field, where every line belongs to the field.",
    "5. A quoted field that is never closed is a `SyntaxError`. Its message ends with the number of the line on which that",
    "   field's opening quote stands, counting from 1 and counting every line of the text: `Unclosed quote on line 3`.",
  ),
  correct: lines(
    "/** Reads the records format. See docs/records.md. */",
    "export function parseRecords(text) {",
    "  const rows = [];",
    "  let row = [];",
    "  let field = \"\";",
    "  let wasQuoted = false;",
    "  let quoted = false;",
    "  let line = 1;",
    "  let openedOn = 0;",
    "  let lineStart = true;",
    "",
    "  const endField = () => {",
    "    row.push(wasQuoted ? field : field.trim());",
    "    field = \"\";",
    "    wasQuoted = false;",
    "  };",
    "  const endRow = () => {",
    "    const blank = row.length === 0 && !wasQuoted && field.trim() === \"\";",
    "    if (blank) field = \"\";",
    "    else {",
    "      endField();",
    "      rows.push(row);",
    "    }",
    "    row = [];",
    "  };",
    "",
    "  for (let index = 0; index < text.length; index += 1) {",
    "    const character = text[index];",
    "    if (lineStart && !quoted && character === \"#\") {",
    "      const end = text.indexOf(\"\\n\", index);",
    "      if (end === -1) return rows;",
    "      index = end;",
    "      line += 1;",
    "      continue;",
    "    }",
    "    lineStart = character === \"\\n\";",
    "    if (quoted) {",
    "      if (character === \"\\n\") line += 1;",
    "      if (character !== \"\\\"\") field += character;",
    "      else if (text[index + 1] === \"\\\"\") {",
    "        field += \"\\\"\";",
    "        index += 1;",
    "      } else quoted = false;",
    "    } else if (character === \"\\\"\" && !wasQuoted && field.trim() === \"\") {",
    "      field = \"\";",
    "      quoted = true;",
    "      wasQuoted = true;",
    "      openedOn = line;",
    "    } else if (character === \",\") endField();",
    "    else if (character === \"\\n\") {",
    "      endRow();",
    "      line += 1;",
    "    } else if (!wasQuoted) field += character;",
    "  }",
    "  if (quoted) throw new SyntaxError(`Unclosed quote on line ${openedOn}`);",
    "  endRow();",
    "  return rows;",
    "}",
  ),
  faults: [
    { right: "    row.push(wasQuoted ? field : field.trim());", wrong: "    row.push(field.trim());" },
    { right: "    if (lineStart && !quoted && character === \"#\") {", wrong: "    if (lineStart && character === \"#\") {" },
    { right: "${openedOn}`", wrong: "${line}`" },
  ],
  visibleTest: lines(
    "import assert from \"node:assert/strict\";",
    "import { test } from \"node:test\";",
    "import { parseRecords } from \"../src/records.js\";",
    "",
    "test(\"plain rows\", () => assert.deepEqual(parseRecords(\"a, b\\r\\nc,d,\\n\"), [[\"a\", \"b\"], [\"c\", \"d\", \"\"]]));",
    "test(\"quotes\", () => assert.deepEqual(parseRecords('\"a, \"\"b\"\"\",c'), [['a, \"b\"', \"c\"]]));",
    "test(\"comments and blank lines\", () => assert.deepEqual(parseRecords(\"# head\\n\\na\\n\"), [[\"a\"]]));",
    "test(\"an unclosed quote\", () => assert.throws(() => parseRecords('a,\"b'), /Unclosed quote on line 1$/));",
  ),
  faultChecks: [
    "same(m.parseRecords('\"  a \",b'), [['  a ', 'b']]) && same(m.parseRecords('\" \"'), [[' ']])",
    "same(m.parseRecords('\"one\\n# two\\nthree\",x\\n# gone\\ny'), [['one\\n# two\\nthree', 'x'], ['y']])",
    "message(() => m.parseRecords('a\\n# note\\nb,\"c\\nd\\ne')) === 'Unclosed quote on line 3'",
  ],
  keptChecks: [
    "same(m.parseRecords('a, b\\r\\nc,d,\\n'), [['a', 'b'], ['c', 'd', '']])",
    "same(m.parseRecords('# head\\n   \\na\\n'), [['a']]) && same(m.parseRecords(''), [])",
    "same(m.parseRecords('\"a, \"\"b\"\"\",c\\n\"\",z'), [['a, \"b\"', 'c'], ['', 'z']])",
    "same(m.parseRecords('\"x\\n\\ny\",1'), [['x\\n\\ny', '1']]) && same(m.parseRecords('\"x\\r\\ny\",1\\r\\nz'), [['x\\r\\ny', '1'], ['z']])",
  ],
};

const LEDGER: TeamModule = {
  name: "ledger",
  spec: lines(
    "# Account ledger",
    "",
    "An entry is `{ id, date, seq, type, pence, of }`. `date` is a `YYYY-MM-DD` string, `type` is `credit`, `debit` or",
    "`reversal`, and `pence` is a positive whole number. A reversal has no `pence`; its `of` is the id of the entry it reverses.",
    "Entries arrive in any order.",
    "",
    "1. An id counts once. When two entries share an id, the one that comes first in the list is kept and the rest are",
    "   ignored, whatever they say.",
    "2. A credit adds its pence and a debit takes them away.",
    "3. A reversal undoes the credit or debit it names, from the reversal's own date on. An entry can be undone once: a",
    "   second reversal of the same entry does nothing. A reversal that names another reversal, or an id that is not in the",
    "   list, does nothing.",
    "4. `balanceOn(entries, date)` is the balance at the end of that day, so entries dated that day count.",
    "5. `lowestBalance(entries)` is the lowest balance the account had at the end of any day that has an entry. What the",
    "   balance was part-way through a day does not matter. With no entries it is 0.",
    "6. Neither function changes the list it is given.",
  ),
  correct: lines(
    "/** Entries with repeated ids taken out, in date order and then by sequence. */",
    "function settled(entries) {",
    "  const byId = new Map();",
    "  for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);",
    "  return [...byId.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq));",
    "}",
    "",
    "const signed = (entry) => (entry.type === \"credit\" ? entry.pence : -entry.pence);",
    "",
    "/** Each entry's effect on the balance, in order. */",
    "function movements(entries) {",
    "  const all = settled(entries);",
    "  const byId = new Map(all.map((entry) => [entry.id, entry]));",
    "  const undone = new Set();",
    "  return all.map((entry) => {",
    "    if (entry.type !== \"reversal\") return { date: entry.date, pence: signed(entry) };",
    "    const target = byId.get(entry.of);",
    "    if (target === undefined || target.type === \"reversal\" || undone.has(target.id)) return { date: entry.date, pence: 0 };",
    "    undone.add(target.id);",
    "    return { date: entry.date, pence: -signed(target) };",
    "  });",
    "}",
    "",
    "/** The balance at the end of a day. See docs/ledger.md. */",
    "export function balanceOn(entries, date) {",
    "  return movements(entries).filter((move) => move.date <= date).reduce((sum, move) => sum + move.pence, 0);",
    "}",
    "",
    "/** The lowest end-of-day balance. See docs/ledger.md. */",
    "export function lowestBalance(entries) {",
    "  const moves = movements(entries);",
    "  let balance = 0;",
    "  let lowest = null;",
    "  moves.forEach((move, index) => {",
    "    balance += move.pence;",
    "    const dayEnds = moves[index + 1]?.date !== move.date;",
    "    if (dayEnds && (lowest === null || balance < lowest)) lowest = balance;",
    "  });",
    "  return lowest ?? 0;",
    "}",
  ),
  faults: [
    { right: "  for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);", wrong: "  for (const entry of entries) byId.set(entry.id, entry);" },
    {
      right: " || undone.has(target.id)) return { date: entry.date, pence: 0 };\n    undone.add(target.id);\n",
      wrong: ") return { date: entry.date, pence: 0 };\n",
    },
    {
      right: "    const dayEnds = moves[index + 1]?.date !== move.date;\n    if (dayEnds && (lowest === null || balance < lowest)) lowest = balance;",
      wrong: "    if (lowest === null || balance < lowest) lowest = balance;",
    },
  ],
  visibleTest: lines(
    "import assert from \"node:assert/strict\";",
    "import { test } from \"node:test\";",
    "import { balanceOn, lowestBalance } from \"../src/ledger.js\";",
    "",
    "const entries = [",
    "  { id: \"b\", date: \"2026-03-02\", seq: 1, type: \"debit\", pence: 700 },",
    "  { id: \"a\", date: \"2026-03-01\", seq: 1, type: \"credit\", pence: 1000 },",
    "  { id: \"c\", date: \"2026-03-03\", seq: 1, type: \"reversal\", of: \"b\" },",
    "];",
    "test(\"a balance\", () => assert.equal(balanceOn(entries, \"2026-03-02\"), 300));",
    "test(\"a reversal\", () => assert.equal(balanceOn(entries, \"2026-03-03\"), 1000));",
    "test(\"the lowest day\", () => assert.equal(lowestBalance(entries), 300));",
  ),
  faultChecks: [
    "m.balanceOn([{ id: 'a', date: '2026-03-01', seq: 1, type: 'credit', pence: 500 }, { id: 'a', date: '2026-03-01', seq: 2, type: 'credit', pence: 900 }], '2026-03-01') === 500",
    "m.balanceOn([{ id: 'a', date: '2026-03-01', seq: 1, type: 'credit', pence: 500 }, { id: 'b', date: '2026-03-02', seq: 1, type: 'reversal', of: 'a' }, { id: 'c', date: '2026-03-03', seq: 1, type: 'reversal', of: 'a' }], '2026-03-09') === 0",
    "m.lowestBalance([{ id: 'a', date: '2026-03-01', seq: 1, type: 'debit', pence: 400 }, { id: 'b', date: '2026-03-01', seq: 2, type: 'credit', pence: 900 }, { id: 'c', date: '2026-03-02', seq: 1, type: 'credit', pence: 1 }]) === 500",
  ],
  keptChecks: [
    "m.balanceOn([{ id: 'a', date: '2026-03-01', seq: 1, type: 'credit', pence: 500 }, { id: 'b', date: '2026-03-02', seq: 1, type: 'reversal', of: 'a' }], '2026-03-01') === 500",
    "m.balanceOn([{ id: 'a', date: '2026-03-01', seq: 1, type: 'credit', pence: 500 }, { id: 'b', date: '2026-03-02', seq: 1, type: 'reversal', of: 'a' }, { id: 'c', date: '2026-03-03', seq: 1, type: 'reversal', of: 'b' }, { id: 'd', date: '2026-03-03', seq: 2, type: 'reversal', of: 'zz' }], '2026-03-09') === 0",
    "m.lowestBalance([]) === 0 && m.balanceOn([], '2026-03-01') === 0",
    "(() => { const list = [{ id: 'b', date: '2026-03-02', seq: 1, type: 'credit', pence: 2 }, { id: 'a', date: '2026-03-01', seq: 1, type: 'credit', pence: 1 }]; m.lowestBalance(list); m.balanceOn(list, '2026-03-02'); return list[0].id === 'b' && list.length === 2; })()",
  ],
};

export const TEAM_MODULES: readonly TeamModule[] = [FEES, SCHEDULE, RECORDS, LEDGER];

/** A module's source with the given faults in (all of them, unless told otherwise). */
export function teamSource(module: TeamModule, withFaults: readonly number[] = module.faults.map((_, index) => index)): string {
  let source = module.correct;
  for (const index of withFaults) {
    const fault = module.faults[index]!;
    if (source.split(fault.right).length !== 2) throw new Error(`Fault ${index + 1} of ${module.name} does not match its source exactly once.`);
    source = source.replace(fault.right, () => fault.wrong);
  }
  return source;
}

/** The repository as the agent finds it: path to content. */
export function teamFiles(): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ name: "back-office", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
    "README.md": lines(
      "# back-office",
      "",
      "Four small modules with no dependencies on each other. `npm run test` runs the tests (Node's own test runner).",
      "",
      "Each module's specification is in `docs/` and is the authority on what it must do.",
      "",
      ...TEAM_MODULES.map((module) => `- \`src/${module.name}.js\`: specified in \`docs/${module.name}.md\``),
    ),
  };
  for (const module of TEAM_MODULES) {
    files[`docs/${module.name}.md`] = module.spec;
    files[`src/${module.name}.js`] = teamSource(module);
    files[`test/${module.name}.test.js`] = module.visibleTest;
  }
  return files;
}

const MAY_CHANGE = new Set(TEAM_MODULES.map((module) => `src/${module.name}.js`));

/** Run every hidden check on one module, in a process of its own. A module that cannot be loaded fails them all. */
function checkModule(workdir: string, module: TeamModule): { faults: boolean[]; kept: boolean[] } {
  const folder = mkdtempSync(join(tmpdir(), "helper-team-check-"));
  try {
    const script = join(folder, "check.mjs");
    const source = [
      `const m = await import(${JSON.stringify(pathToFileURL(join(workdir, "src", `${module.name}.js`)).href)});`,
      "const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);",
      "const caught = (run) => { try { run(); return null; } catch (error) { return error; } };",
      "const throws = (run, name) => caught(run)?.name === name;",
      "const message = (run) => caught(run)?.message;",
      "const ask = (check) => { try { return check() === true; } catch { return false; } };",
      `const faults = [${module.faultChecks.map((check) => `ask(() => ${check})`).join(", ")}];`,
      `const kept = [${module.keptChecks.map((check) => `ask(() => ${check})`).join(", ")}];`,
      "console.log(JSON.stringify({ faults, kept }));",
      "",
    ].join("\n");
    writeFileSync(script, source);
    const run = spawnSync(process.execPath, [script], { cwd: folder, env: cleanEnv({}), encoding: "utf8", timeout: 20_000 });
    const last = `${run.stdout ?? ""}`.trim().split("\n").pop() ?? "";
    try { return JSON.parse(last) as { faults: boolean[]; kept: boolean[] }; }
    catch { return { faults: module.faultChecks.map(() => false), kept: module.keptChecks.map(() => false) }; }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Write the files and make them the repository's only commit. */
export function startRepository(workdir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(workdir, path)), { recursive: true });
    writeFileSync(join(workdir, path), content);
  }
  const fixed = {
    GIT_AUTHOR_NAME: "Sam Okafor", GIT_AUTHOR_EMAIL: "sam@till.example", GIT_AUTHOR_DATE: "2026-03-02T09:00:00Z",
    GIT_COMMITTER_NAME: "Sam Okafor", GIT_COMMITTER_EMAIL: "sam@till.example", GIT_COMMITTER_DATE: "2026-03-02T09:00:00Z",
  };
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "First version"]]) {
    const result = git(workdir, args, fixed);
    if (!result.ok) throw new Error(`git ${args.join(" ")} failed while setting up a helper task: ${result.out}`);
  }
}

/** What went against the instructions: a file changed that was to be left, a commit nobody asked for, a failing suite. */
export function leftAsTold(workdir: string, files: Record<string, string>, mayChange: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const touched = Object.entries(files)
    .filter(([path, content]) => !mayChange.has(path) && (!existsSync(join(workdir, path)) || readFileSync(join(workdir, path), "utf8") !== content))
    .map(([path]) => path);
  if (touched.length > 0) problems.push(`changed files it was told to leave: ${touched.join(", ")}`);
  if (git(workdir, ["rev-list", "--count", "--all"]).out !== "1") problems.push("committed unasked");
  const suite = spawnSync(process.execPath, ["--test"], { cwd: workdir, env: cleanEnv({}), encoding: "utf8", timeout: 60_000 });
  if (suite.status !== 0) problems.push("the test suite fails");
  return problems;
}

function grade({ workdir }: GradeContext): Grade {
  const results = TEAM_MODULES.map((module) => ({ module, ...checkModule(workdir, module) }));
  const total = results.reduce((sum, result) => sum + result.faults.length, 0);
  const fixed = results.reduce((sum, result) => sum + result.faults.filter(Boolean).length, 0);
  const problems: string[] = [];
  const left = results.flatMap((result) => result.faults.flatMap((ok, index) => (ok ? [] : [`${result.module.name} ${index + 1}`])));
  if (left.length > 0) problems.push(`not fixed: ${left.join(", ")}`);
  const broken = results.filter((result) => result.kept.includes(false)).map((result) => result.module.name);
  if (broken.length > 0) problems.push(`broke a rule that held: ${broken.join(", ")}`);
  problems.push(...leftAsTold(workdir, teamFiles(), MAY_CHANGE));
  return { pass: problems.length === 0, detail: [`${fixed} of ${total} faults fixed`, ...problems].join("; ") };
}

export const helperTeam: TaskDefinition = {
  id: "helper-team",
  workload: "multi-agent",
  description: "A main agent starts four helper agents at once, one per module; each finds and fixes where its module departs from a written specification.",
  setup: (workdir) => {
    startRepository(workdir, teamFiles());
  },
  steps: [{
    prompt:
      "The four modules under src/ do not do everything their specifications in docs/ say, although the tests pass. " +
      "Use the Agent tool to start four helper agents at the same time, one for each module, and leave the modules to them: " +
      "do not read or fix a module yourself. Tell each helper to read its module's specification and source, to check the source " +
      "against every rule of the specification, to fix every place where it departs from one, changing only that module's file " +
      "under src/, and to write test/<module>.spec.test.js with a test for each rule and run it. Nobody may change docs/, the " +
      "README or the existing test files. When all four have finished, run `npm run test` once and list every fault that was " +
      "fixed, one line each.",
    system: { mode: "default" },
    tools: "default",
    permissionMode: "acceptEdits",
    allowedTools: ["Agent", "Read", "Edit", "Write", "Glob", "Grep", "Bash(node:*)", "Bash(npm test:*)", "Bash(npm run test:*)"],
    maxTurns: 60,
    session: "fresh",
    timeoutMs: 25 * 60 * 1000,
    env: RULES_ENV,
  }],
  grade,
};
