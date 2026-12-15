/** Reference for billing.md. Whole-number arithmetic throughout. */
const PRICES = { basic: 900n, team: 1500n, scale: 2600n };
const day = (text) => Date.parse(`${text}T00:00:00Z`) / 86_400_000;

/** In fifths of a penny, so that 20% off stays whole. */
const fifths = (plan, seats) => {
  const all = BigInt(seats);
  const full = all > 10n ? 10n : all;
  return PRICES[plan] * (full * 5n + (all - full) * 4n);
};

/** Share `total` over exact amounts (numerators over one denominator): down, then one each by largest remainder. */
function share(total, numerators, denominator) {
  const shares = numerators.map((numerator) => numerator / denominator);
  const lost = numerators.map((numerator, index) => ({ index, rest: numerator % denominator }));
  lost.sort((a, b) => (a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1));
  let missing = total - shares.reduce((sum, amount) => sum + amount, 0n);
  for (const { index } of lost) { if (missing <= 0n) break; shares[index] += 1n; missing -= 1n; }
  return shares;
}

export function invoice({ start, end, plan, seats, changes, coupon, creditPence, vatPercent }) {
  const stretches = [{ from: start, plan, seats }];
  const ordered = changes.map((change, index) => ({ change, index }))
    .filter(({ change }) => change.date >= start && change.date < end)
    .sort((a, b) => (a.change.date < b.change.date ? -1 : a.change.date > b.change.date ? 1 : a.index - b.index));
  for (const { change } of ordered) {
    const now = stretches[stretches.length - 1];
    const next = { from: change.date, plan: change.plan ?? now.plan, seats: change.seats ?? now.seats };
    if (fifths(next.plan, next.seats) < fifths(now.plan, now.seats)) continue;
    if (next.plan === now.plan && next.seats === now.seats) continue;
    if (now.from === change.date) {
      stretches.pop();
      const before = stretches[stretches.length - 1];
      if (before !== undefined && before.plan === next.plan && before.seats === next.seats) continue;
    }
    stretches.push(next);
  }
  const days = BigInt(day(end) - day(start));
  const denominator = days * 5n;
  const lines = stretches.map((stretch, index) => ({ ...stretch, to: stretches[index + 1]?.from ?? end }));
  const exact = lines.map((line) => fifths(line.plan, line.seats) * BigInt(day(line.to) - day(line.from)));
  const sum = exact.reduce((total, amount) => total + amount, 0n);
  const subtotal = (2n * sum + denominator) / (2n * denominator);
  const amounts = share(subtotal, exact, denominator);

  const discounts = lines.map(() => 0n);
  let discount = 0n;
  if (coupon !== null) {
    const chosen = lines.map((line, index) => index).filter((index) => coupon.plans.includes(lines[index].plan));
    const base = chosen.reduce((total, index) => total + amounts[index], 0n);
    discount = (base * BigInt(coupon.percent)) / 100n;
    if (coupon.maxPence !== null && discount > BigInt(coupon.maxPence)) discount = BigInt(coupon.maxPence);
    if (base > 0n) share(discount, chosen.map((index) => amounts[index] * discount), base).forEach((amount, at) => { discounts[chosen[at]] = amount; });
  }
  const after = subtotal - discount;
  const credit = BigInt(creditPence);
  const creditUsed = credit < after ? credit : after;
  const taxed = (after - creditUsed) * BigInt(vatPercent);
  let vat = taxed / 100n;
  const rest = taxed % 100n;
  if (rest > 50n || (rest === 50n && vat % 2n === 1n)) vat += 1n;
  return {
    lines: lines.map((line, index) => ({ from: line.from, to: line.to, plan: line.plan, seats: line.seats, amount: Number(amounts[index]), discount: Number(discounts[index]) })),
    subtotal: Number(subtotal), discount: Number(discount), creditUsed: Number(creditUsed), creditLeft: Number(credit - creditUsed),
    vat: Number(vat), total: Number(after - creditUsed + vat),
  };
}
