/** Reference for cron.md. */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;

function field(text, low, high, names, stepHigh, special) {
  const values = new Set();
  const extras = [];
  const wrong = () => { throw new SyntaxError(`Not a schedule field: ${text}`); };
  const value = (word) => {
    const named = names.indexOf(word.toLowerCase());
    const number = named !== -1 ? named + low : /^\d+$/.test(word) ? Number(word) : wrong();
    if (number < low || number > high) wrong();
    return number;
  };
  for (const part of text.split(",")) {
    const extra = special?.(part, value);
    if (extra !== undefined) { extras.push(extra); continue; }
    const [range, step, ...more] = part.split("/");
    if (more.length > 0 || (step !== undefined && !/^\d+$/.test(step)) || Number(step) < 1) wrong();
    const by = step === undefined ? 1 : Number(step);
    const ends = range.split("-");
    let first;
    let last;
    if (range === "*") [first, last] = [low, stepHigh];
    else if (ends.length === 2) [first, last] = ends.map(value);
    else if (ends.length === 1) { first = value(range); last = step === undefined ? first : Math.max(first, stepHigh); }
    else wrong();
    if (last < first) wrong();
    for (let at = first; at <= last; at += by) values.add(at);
  }
  return { values, extras, star: text.startsWith("*") };
}

const lastSunday = (year, month) => {
  const end = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, end.getUTCDate() - end.getUTCDay());
};

export function nextRuns(expression, from, count) {
  const parts = expression.split(" ");
  if (parts.length !== 5) throw new SyntaxError("A schedule has five fields.");
  const minutes = field(parts[0], 0, 59, [], 59);
  const hours = field(parts[1], 0, 23, [], 23);
  const dates = field(parts[2], 1, 31, [], 31, (part) => (part === "L" ? "L" : undefined));
  const months = field(parts[3], 1, 12, MONTHS, 12);
  const weekdays = field(parts[4], 0, 7, DAYS, 6, (part, value) => {
    const match = /^([^#]+)#([1-5])$/.exec(part);
    return match === null ? undefined : { day: value(match[1]) % 7, nth: Number(match[2]) };
  });
  const onDay = (day) => {
    const date = new Date(day);
    if (!months.values.has(date.getUTCMonth() + 1)) return false;
    const number = date.getUTCDate();
    const weekday = date.getUTCDay();
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    const byDate = dates.values.has(number) || (dates.extras.length > 0 && number === last);
    const byWeekday = weekdays.values.has(weekday) || (weekday === 0 && weekdays.values.has(7)) ||
      weekdays.extras.some((extra) => extra.day === weekday && Math.ceil(number / 7) === extra.nth);
    return dates.star || weekdays.star ? byDate && byWeekday : byDate || byWeekday;
  };
  const start = Date.parse(from);
  const limit = new Date(start);
  limit.setUTCFullYear(limit.getUTCFullYear() + 8);
  const found = [];
  const firstDay = Math.floor(start / DAY) * DAY - DAY;
  const hourList = [...hours.values].sort((a, b) => a - b);
  const minuteList = [...minutes.values].sort((a, b) => a - b);
  for (let day = firstDay; day <= limit.getTime() + DAY && found.length < count; day += DAY) {
    if (!onDay(day)) continue;
    const year = new Date(day).getUTCFullYear();
    const spring = lastSunday(year, 2);
    const autumn = lastSunday(year, 9);
    const runs = new Set();
    for (const hour of hourList) {
      for (const minute of minuteList) {
        const local = day + (hour * 60 + minute) * MINUTE;
        if (day === spring && hour === 1) { if (!hours.star) runs.add(spring + 60 * MINUTE); continue; }
        if (day === autumn && hour === 1) { runs.add(local - 60 * MINUTE); if (hours.star) runs.add(local); continue; }
        const summer = local >= spring + 120 * MINUTE && local < autumn + 120 * MINUTE && !(day === autumn && hour >= 2);
        runs.add(summer ? local - 60 * MINUTE : local);
      }
    }
    for (const run of [...runs].sort((a, b) => a - b)) if (run > start && run <= limit.getTime() && found.length < count) found.push(run);
  }
  return found.map((run) => new Date(run).toISOString().replace(".000Z", "Z"));
}
