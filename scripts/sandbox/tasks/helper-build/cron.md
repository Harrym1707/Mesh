# Schedule times

`nextRuns(expression, from, count)` returns the next `count` times at which a schedule runs, strictly after `from`. `from` and the
results are UTC times such as `2026-03-29T01:00:00Z`. The expression is in London time.

1. The expression has five fields separated by spaces: minute (0-59), hour (0-23), day of the month (1-31), month (1-12) and day
   of the week (0-7, where 0 and 7 are both Sunday).
2. A field is a list of parts separated by commas. A part is `*`, a number `a`, or a range `a-b`, and may be followed by a step
   `/n`: `*/n` is every n-th value starting at the lowest, `a-b/n` every n-th value from `a`, and `a/n` the same from `a` to the
   field's highest value. For the day of the week, `*/n` and `a/n` count up to 6 and not 7.
3. Months may be written `jan` to `dec` and days of the week `sun` to `sat`, in either case, anywhere a number may stand except as a step.
4. The day of the month may also have the part `L`, the last day of the month. The day of the week may also have the part `d#n`
   (n from 1 to 5), the n-th such day in the month.
5. A day must match the month. If the day of the month and the day of the week both start with something other than `*`, a day matches when
   either does. If one of them, or both, starts with `*`, a day matches only when both do; so `*/2` in one and `mon` in the other means
   Mondays that are also odd days.
6. London is at UTC, and an hour ahead from 01:00 UTC on the last Sunday of March to 01:00 UTC on the last Sunday of October.
7. When the clocks go forward, the local times 01:00 to 01:59 do not happen. If the hour field starts with `*`, the runs in that hour are
   lost. Otherwise they become a single run at the moment the clocks change, which is 02:00 local time.
8. When the clocks go back, the local times 01:00 to 01:59 happen twice. If the hour field starts with `*`, the runs in that hour happen both times.
   Otherwise they happen only the first time.
9. No time appears twice in the result. A schedule is searched for eight years from `from`; if it has fewer runs than `count` in that time, the result is
   shorter.
10. A field that breaks rules 1 to 4 (a wrong number of fields, a value out of range, a range that runs backwards, a step below 1, anything that is
    not a part) is a `SyntaxError`.
