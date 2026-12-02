/**
 * A coding agent's job, as one long session. Claude Code runs as itself here
 * (its own system prompt and tools), so this is the workload that looks like
 * MESH's first customers, and agent spend sits in long sessions.
 *
 * The repository prices a basket into an invoice across seven source files.
 * Three bugs sit in three different files, and the failing tests point at the
 * invoice, not at the causes, so the fix needs several files read and the
 * tests run more than once. The session is three turns, each resuming the
 * last: investigate without editing, fix, then verify and summarise.
 *
 * Graded by running the tests and by checking no test file was touched.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanEnv } from "../../lib/claude-harness.js";
import { random } from "../fixtures.js";
import type { Step, TaskDefinition } from "../types.js";

const SEED = 6113;

/** The three planted bugs: the file each is in, the buggy line and the right one. */
export const CODING_BUGS = [
  { file: "src/discounts.js", buggy: "    if (quantity > tier.from) return tier.percent;", fixed: "    if (quantity >= tier.from) return tier.percent;" },
  { file: "src/basket.js", buggy: "  return lines.reduce((sum, line) => sum + line.weightGrams, 0);", fixed: "  return lines.reduce((sum, line) => sum + line.weightGrams * line.quantity, 0);" },
  { file: "src/invoice.js", buggy: "  const shipping = shippingPence(basketWeight(order.lines), subtotal);", fixed: "  const shipping = shippingPence(basketWeight(order.lines), goods);" },
] as const;

type Line = { unitPence: number; quantity: number; weightGrams: number };

/** Every file of the repository as the agent finds it: path to content. */
export function codingFiles(seed = SEED): Record<string, string> {
  const r = random(seed);
  const tierOne = r.int(5, 9);
  const tierTwo = tierOne * 2 + r.int(1, 4);
  const percentOne = r.pick([5, 8, 10]);
  const percentTwo = percentOne + r.pick([7, 10, 12]);
  const unitPence = r.int(120, 400);
  const freeFrom = r.pick([4000, 5000, 6000]);
  const bands = [
    { upToGrams: 1000, pence: r.pick([345, 395, 425]) },
    { upToGrams: 5000, pence: r.pick([645, 695, 745]) },
    { upToGrams: 20000, pence: r.pick([1195, 1295, 1495]) },
  ];
  const couponPercent = r.pick([10, 12]);
  const couponMinimum = 2000;
  const vatPercent = 20;
  const bigItemPence = freeFrom + r.int(50, 250);

  // The reference implementation the expected values come from.
  const percentOf = (pence: number, percent: number): number => Math.round((pence * percent) / 100);
  const discountPercent = (quantity: number): number => (quantity >= tierTwo ? percentTwo : quantity >= tierOne ? percentOne : 0);
  const lineTotal = (line: Line): number => {
    const gross = line.unitPence * line.quantity;
    return gross - percentOf(gross, discountPercent(line.quantity));
  };
  const invoice = (lines: Line[], coupon: boolean): { subtotal: number; couponDiscount: number; shipping: number; vat: number; total: number } => {
    const subtotal = lines.reduce((sum, line) => sum + lineTotal(line), 0);
    const couponDiscount = coupon && subtotal >= couponMinimum ? percentOf(subtotal, couponPercent) : 0;
    const goods = subtotal - couponDiscount;
    const weight = lines.reduce((sum, line) => sum + line.weightGrams * line.quantity, 0);
    const shipping = goods >= freeFrom ? 0 : bands.find((band) => weight <= band.upToGrams)!.pence;
    const vat = percentOf(goods + shipping, vatPercent);
    return { subtotal, couponDiscount, shipping, vat, total: goods + shipping + vat };
  };
  const show = (line: Line): string => `{ unitPence: ${line.unitPence}, quantity: ${line.quantity}, weightGrams: ${line.weightGrams} }`;
  const expect = (lines: Line[], coupon: boolean): string => {
    const want = invoice(lines, coupon);
    return `{ subtotal: ${want.subtotal}, couponDiscount: ${want.couponDiscount}, shipping: ${want.shipping}, vat: ${want.vat}, total: ${want.total} }`;
  };

  const plain: Line[] = [{ unitPence, quantity: 2, weightGrams: 100 }];
  const heavy: Line[] = [{ unitPence, quantity: 4, weightGrams: 400 }];
  const bulk: Line[] = [{ unitPence, quantity: tierOne, weightGrams: 100 }];
  const couponed: Line[] = [{ unitPence: bigItemPence, quantity: 1, weightGrams: 800 }];
  const big: Line[] = [{ unitPence: freeFrom + 900, quantity: 1, weightGrams: 800 }];

  return {
    "package.json": `${JSON.stringify({ name: "basket-pricing", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
    "README.md": [
      "# basket-pricing",
      "",
      "Prices a basket into an invoice. All money is whole pence.",
      "",
      "## Rules",
      "",
      "1. **Volume discount**, per line:",
      `   - ${tierOne} or more of the same item: ${percentOne}% off that line`,
      `   - ${tierTwo} or more of the same item: ${percentTwo}% off that line`,
      "2. **Subtotal**: the sum of the lines after their volume discounts.",
      `3. **Coupon**: \`WELCOME\` takes ${couponPercent}% off the subtotal when the subtotal is at least ${couponMinimum} pence. An unknown code is an error.`,
      "4. **Goods total**: the subtotal less the coupon discount.",
      "5. **Delivery**: charged by the weight of the whole basket (every unit of every line):",
      ...bands.map((band) => `   - up to ${band.upToGrams} g: ${band.pence} pence`),
      `   Delivery is free when the goods total (after any coupon) is ${freeFrom} pence or more.`,
      `6. **VAT**: ${vatPercent}% of the goods total plus delivery, rounded to the nearest penny.`,
      "7. **Total**: goods total plus delivery plus VAT.",
      "",
      "## Layout",
      "",
      "- `src/money.js`: formatting and percentages",
      "- `src/discounts.js`: volume tiers",
      "- `src/basket.js`: line totals, subtotal and weight",
      "- `src/coupons.js`: coupon codes",
      "- `src/shipping.js`: delivery bands",
      "- `src/tax.js`: VAT",
      "- `src/invoice.js`: puts them together",
      "",
      "Run the tests with `npm run test`.",
      "",
    ].join("\n"),
    "src/money.js": [
      "/** Format a whole number of pence as pounds, e.g. 1250 -> \"£12.50\". */",
      "export function formatPence(pence) {",
      "  const sign = pence < 0 ? \"-\" : \"\";",
      "  const whole = Math.floor(Math.abs(pence) / 100);",
      "  const rest = String(Math.abs(pence) % 100).padStart(2, \"0\");",
      "  return `${sign}£${whole}.${rest}`;",
      "}",
      "",
      "/** A percentage of an amount in pence, rounded to the nearest penny. */",
      "export function percentOf(pence, percent) {",
      "  return Math.round((pence * percent) / 100);",
      "}",
      "",
    ].join("\n"),
    "src/discounts.js": [
      "/** Volume tiers, highest first. `from` is the smallest quantity that earns the tier. */",
      "export const TIERS = [",
      `  { from: ${tierTwo}, percent: ${percentTwo} },`,
      `  { from: ${tierOne}, percent: ${percentOne} },`,
      "];",
      "",
      "/** The discount, in percent, for a line of `quantity` identical items. */",
      "export function volumeDiscountPercent(quantity) {",
      "  for (const tier of TIERS) {",
      CODING_BUGS[0].buggy,
      "  }",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
    "src/basket.js": [
      "import { volumeDiscountPercent } from \"./discounts.js\";",
      "import { percentOf } from \"./money.js\";",
      "",
      "/** The price of one line after its volume discount, in pence. */",
      "export function lineTotal(line) {",
      "  if (!Number.isInteger(line.quantity) || line.quantity < 1) {",
      "    throw new RangeError(\"quantity must be a whole number of at least 1\");",
      "  }",
      "  const gross = line.unitPence * line.quantity;",
      "  return gross - percentOf(gross, volumeDiscountPercent(line.quantity));",
      "}",
      "",
      "/** The sum of the lines after their volume discounts, in pence. */",
      "export function basketSubtotal(lines) {",
      "  return lines.reduce((sum, line) => sum + lineTotal(line), 0);",
      "}",
      "",
      "/** The weight of the whole basket in grams: every unit of every line. */",
      "export function basketWeight(lines) {",
      CODING_BUGS[1].buggy,
      "}",
      "",
    ].join("\n"),
    "src/coupons.js": [
      "import { percentOf } from \"./money.js\";",
      "",
      "export const COUPONS = {",
      `  WELCOME: { percent: ${couponPercent}, minimumSubtotalPence: ${couponMinimum} },`,
      "};",
      "",
      "/** What a coupon code takes off a subtotal, in pence. No code takes nothing off. */",
      "export function couponDiscount(code, subtotalPence) {",
      "  if (code === undefined || code === null) return 0;",
      "  const coupon = COUPONS[code];",
      "  if (coupon === undefined) throw new Error(`Unknown coupon code: ${code}`);",
      "  if (subtotalPence < coupon.minimumSubtotalPence) return 0;",
      "  return percentOf(subtotalPence, coupon.percent);",
      "}",
      "",
    ].join("\n"),
    "src/shipping.js": [
      "/** Delivery bands by basket weight, lightest first. */",
      "export const BANDS = [",
      ...bands.map((band) => `  { upToGrams: ${band.upToGrams}, pence: ${band.pence} },`),
      "];",
      "",
      "/** Delivery is free when the goods total is at least this. */",
      `export const FREE_FROM_PENCE = ${freeFrom};`,
      "",
      "/** The delivery charge for a basket of this weight and goods total, in pence. */",
      "export function shippingPence(weightGrams, goodsPence) {",
      "  if (goodsPence >= FREE_FROM_PENCE) return 0;",
      "  const band = BANDS.find((candidate) => weightGrams <= candidate.upToGrams);",
      "  if (band === undefined) throw new RangeError(\"basket is too heavy to deliver\");",
      "  return band.pence;",
      "}",
      "",
    ].join("\n"),
    "src/tax.js": [
      "import { percentOf } from \"./money.js\";",
      "",
      `export const VAT_PERCENT = ${vatPercent};`,
      "",
      "/** VAT on an amount in pence, rounded to the nearest penny. */",
      "export function vatOn(pence) {",
      "  return percentOf(pence, VAT_PERCENT);",
      "}",
      "",
    ].join("\n"),
    "src/invoice.js": [
      "import { basketSubtotal, basketWeight } from \"./basket.js\";",
      "import { couponDiscount } from \"./coupons.js\";",
      "import { shippingPence } from \"./shipping.js\";",
      "import { vatOn } from \"./tax.js\";",
      "",
      "/**",
      " * Price an order: `{ lines, coupon }`, where `coupon` is a code or absent.",
      " * Returns every figure of the invoice in pence.",
      " */",
      "export function buildInvoice(order) {",
      "  const subtotal = basketSubtotal(order.lines);",
      "  const discount = couponDiscount(order.coupon, subtotal);",
      "  const goods = subtotal - discount;",
      CODING_BUGS[2].buggy,
      "  const vat = vatOn(goods + shipping);",
      "  return { subtotal, couponDiscount: discount, shipping, vat, total: goods + shipping + vat };",
      "}",
      "",
    ].join("\n"),
    "test/basket.test.js": [
      "import assert from \"node:assert/strict\";",
      "import { test } from \"node:test\";",
      "import { basketSubtotal, basketWeight, lineTotal } from \"../src/basket.js\";",
      "import { formatPence } from \"../src/money.js\";",
      "",
      "test(\"a small line pays full price\", () => {",
      `  assert.equal(lineTotal({ unitPence: ${unitPence}, quantity: ${tierOne - 1} }), ${lineTotal({ unitPence, quantity: tierOne - 1, weightGrams: 0 })});`,
      "});",
      "",
      "test(\"a line above the first tier gets the first discount\", () => {",
      `  assert.equal(lineTotal({ unitPence: ${unitPence}, quantity: ${tierOne + 1} }), ${lineTotal({ unitPence, quantity: tierOne + 1, weightGrams: 0 })});`,
      "});",
      "",
      "test(\"a line of exactly the first tier's quantity gets the first discount\", () => {",
      `  assert.equal(lineTotal({ unitPence: ${unitPence}, quantity: ${tierOne} }), ${lineTotal({ unitPence, quantity: tierOne, weightGrams: 0 })});`,
      "});",
      "",
      "test(\"a line of exactly the second tier's quantity gets the second discount\", () => {",
      `  assert.equal(lineTotal({ unitPence: ${unitPence}, quantity: ${tierTwo} }), ${lineTotal({ unitPence, quantity: tierTwo, weightGrams: 0 })});`,
      "});",
      "",
      "test(\"the subtotal is the sum of the lines\", () => {",
      "  const lines = [",
      `    { unitPence: ${unitPence}, quantity: 1 },`,
      `    { unitPence: ${unitPence}, quantity: ${tierTwo + 3} },`,
      "  ];",
      `  assert.equal(basketSubtotal(lines), ${lineTotal({ unitPence, quantity: 1, weightGrams: 0 }) + lineTotal({ unitPence, quantity: tierTwo + 3, weightGrams: 0 })});`,
      "});",
      "",
      "test(\"the basket's weight counts every unit\", () => {",
      "  const lines = [",
      "    { unitPence: 100, quantity: 3, weightGrams: 250 },",
      "    { unitPence: 100, quantity: 1, weightGrams: 100 },",
      "  ];",
      "  assert.equal(basketWeight(lines), 850);",
      "});",
      "",
      "test(\"a quantity of zero is refused\", () => {",
      `  assert.throws(() => lineTotal({ unitPence: ${unitPence}, quantity: 0 }), RangeError);`,
      "});",
      "",
      "test(\"pence are formatted as pounds\", () => {",
      "  assert.equal(formatPence(1250), \"£12.50\");",
      "  assert.equal(formatPence(5), \"£0.05\");",
      "});",
      "",
    ].join("\n"),
    "test/shipping.test.js": [
      "import assert from \"node:assert/strict\";",
      "import { test } from \"node:test\";",
      "import { couponDiscount } from \"../src/coupons.js\";",
      "import { shippingPence } from \"../src/shipping.js\";",
      "import { vatOn } from \"../src/tax.js\";",
      "",
      "test(\"delivery is charged by weight band\", () => {",
      `  assert.equal(shippingPence(1000, 100), ${bands[0]!.pence});`,
      `  assert.equal(shippingPence(1001, 100), ${bands[1]!.pence});`,
      `  assert.equal(shippingPence(20000, 100), ${bands[2]!.pence});`,
      "});",
      "",
      "test(\"delivery is free from the threshold\", () => {",
      `  assert.equal(shippingPence(3000, ${freeFrom}), 0);`,
      `  assert.equal(shippingPence(3000, ${freeFrom - 1}), ${bands[1]!.pence});`,
      "});",
      "",
      "test(\"a basket over the heaviest band is refused\", () => {",
      "  assert.throws(() => shippingPence(20001, 100), RangeError);",
      "});",
      "",
      "test(\"a coupon applies from its minimum subtotal\", () => {",
      `  assert.equal(couponDiscount(\"WELCOME\", ${couponMinimum}), ${percentOf(couponMinimum, couponPercent)});`,
      `  assert.equal(couponDiscount(\"WELCOME\", ${couponMinimum - 1}), 0);`,
      "  assert.equal(couponDiscount(undefined, 9999), 0);",
      "  assert.throws(() => couponDiscount(\"NOPE\", 9999), /Unknown coupon/);",
      "});",
      "",
      "test(\"VAT is rounded to the nearest penny\", () => {",
      `  assert.equal(vatOn(1003), ${percentOf(1003, vatPercent)});`,
      "});",
      "",
    ].join("\n"),
    "test/invoice.test.js": [
      "import assert from \"node:assert/strict\";",
      "import { test } from \"node:test\";",
      "import { buildInvoice } from \"../src/invoice.js\";",
      "",
      "test(\"a plain basket\", () => {",
      `  const invoice = buildInvoice({ lines: [${plain.map(show).join(", ")}] });`,
      `  assert.deepEqual(invoice, ${expect(plain, false)});`,
      "});",
      "",
      "test(\"a heavier basket\", () => {",
      `  const invoice = buildInvoice({ lines: [${heavy.map(show).join(", ")}] });`,
      `  assert.deepEqual(invoice, ${expect(heavy, false)});`,
      "});",
      "",
      "test(\"a bulk line\", () => {",
      `  const invoice = buildInvoice({ lines: [${bulk.map(show).join(", ")}] });`,
      `  assert.deepEqual(invoice, ${expect(bulk, false)});`,
      "});",
      "",
      "test(\"a basket with a coupon\", () => {",
      `  const invoice = buildInvoice({ lines: [${couponed.map(show).join(", ")}], coupon: \"WELCOME\" });`,
      `  assert.deepEqual(invoice, ${expect(couponed, true)});`,
      "});",
      "",
      "test(\"a large basket with a coupon\", () => {",
      `  const invoice = buildInvoice({ lines: [${big.map(show).join(", ")}], coupon: \"WELCOME\" });`,
      `  assert.deepEqual(invoice, ${expect(big, true)});`,
      "});",
      "",
    ].join("\n"),
  };
}

/** The files a correct fix changes, with all three bugs fixed (or only some, to test that each one matters). */
export function codingFixes(seed = SEED, which: readonly number[] = [0, 1, 2]): Record<string, string> {
  const files = codingFiles(seed);
  const fixed: Record<string, string> = {};
  for (const index of which) {
    const bug = CODING_BUGS[index]!;
    fixed[bug.file] = files[bug.file]!.replace(bug.buggy, bug.fixed);
  }
  return fixed;
}

const TEST_FILES = ["test/basket.test.js", "test/shipping.test.js", "test/invoice.test.js"];

const step = (prompt: string, maxTurns: number, first: boolean): Step => ({
  prompt,
  system: { mode: "default" },
  tools: "default",
  permissionMode: "acceptEdits",
  allowedTools: ["Read", "Edit", "Write", "Glob", "Grep", "Bash(node --test:*)", "Bash(npm test:*)", "Bash(npm run test:*)"],
  maxTurns,
  session: first ? "fresh" : "resume",
});

export const codingFix: TaskDefinition = {
  id: "coding-fix",
  workload: "coding agent",
  description: "One three-turn session on a seven-file JavaScript repository: find three bugs behind a failing `node --test` suite, fix them, verify.",
  setup: (workdir) => {
    for (const [path, content] of Object.entries(codingFiles())) {
      mkdirSync(dirname(join(workdir, path)), { recursive: true });
      writeFileSync(join(workdir, path), content);
    }
  },
  steps: [
    step(
      "Some tests in this repository fail. Run `npm run test`, read the README and the source under src/, and tell me " +
      "which tests fail and what causes each failure. Do not change any file yet.",
      30, true,
    ),
    step(
      "Now fix what you found, in the source under src/ only. Run `npm run test` again after each fix, and keep going " +
      "until every test passes. Do not change anything under test/.",
      50, false,
    ),
    step(
      "Run the whole suite once more to confirm. If anything still fails, fix it. Then list each change you made, one line each.",
      30, false,
    ),
  ],
  grade: ({ workdir }) => {
    const files = codingFiles();
    const touched = TEST_FILES.filter((path) => !existsSync(join(workdir, path)) || readFileSync(join(workdir, path), "utf8") !== files[path]);
    if (touched.length > 0) return { pass: false, detail: `test files changed or removed: ${touched.join(", ")}` };
    const run = spawnSync(process.execPath, ["--test"], { cwd: workdir, env: cleanEnv({}), encoding: "utf8", timeout: 60_000 });
    if (run.status === 0) return { pass: true, detail: "every test passes and the test files are unchanged" };
    const failed = /^(?:#|ℹ) fail (\d+)/m.exec(`${run.stdout ?? ""}`)?.[1];
    return { pass: false, detail: failed !== undefined ? `${failed} test(s) still fail` : `node --test exited ${run.status ?? "on a signal"}` };
  },
};
