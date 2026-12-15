# Subscription invoice

`invoice(input)` works out one month's invoice. `input` is `{ start, end, plan, seats, changes, coupon, creditPence, vatPercent }`. Dates are
`YYYY-MM-DD`; `end` is the first day after the period. Money is in whole pence.

1. A plan costs, per seat for the whole period: `basic` 900, `team` 1,500, `scale` 2,600. From the 11th seat on, a seat costs 20% less; the first ten
   seats keep the full price.
2. `plan` and `seats` are what is in force when the period starts. `changes` is a list of `{ date, plan, seats }`, where `plan` and `seats` are each optional and
   what is left out stays as it is in force. Changes are handled in the order of their dates, and in list order on the same date. A change dated
   before `start`, or on or after `end`, is ignored.
3. A change takes effect from its own date, but only if what it asks for costs at least as much for a whole period as what is in force at that moment.
   One that costs less waits for the next period: it has no effect here, not even on the changes after it.
4. The period is cut into stretches of days over which plan and seats stay the same. A stretch is as long as it can be: if a change leaves plan and seats as they were,
   it starts no new one. A stretch of no days is left out. Each stretch is a line and costs its price for a whole period times
   its days over the days of the period.
5. The subtotal is the exact sum of the stretches, rounded to whole pence with a half going up. Each line's amount is rounded down to whole pence,
   and the pence still missing from the subtotal are given out one each to the lines that lost most by rounding down, the earlier line
   first where two lost the same.
6. `coupon` is `null` or `{ percent, maxPence, plans }`. It takes `percent` off the lines whose plan is in `plans`. The discount is worked out on the
   sum of those lines, rounded down to whole pence, and then held to `maxPence` if that is not `null`. It is shared out over those lines in proportion to their
   amounts, in the same way as in rule 5: rounded down, with the missing pence going to the lines that lost most, the earlier first.
7. Credit is used after the coupon, as much of `creditPence` as the amount allows.
8. VAT is `vatPercent` of what is left after the credit, rounded to whole pence with an exact half going to the even penny.

The result is `{ lines, subtotal, discount, creditUsed, creditLeft, vat, total }`. Each line is `{ from, to, plan, seats, amount, discount }`, with `to` the first day after
the stretch; `amount` is before the discount. `total` is what is to be paid, VAT included.
