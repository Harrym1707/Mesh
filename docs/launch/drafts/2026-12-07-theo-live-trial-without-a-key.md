# When you can't replay a customer's traffic, how do you still prove a saving?

MESH's rule for its own automation is simple to state and annoying to keep:
Theo — the per-customer agent that watches a workload and proposes levers to
cut its bill — never turns on a lossy saving he hasn't proven. "Proven" has
one meaning in this codebase: a replay gate re-runs the customer's own
recorded requests through the candidate change and checks the output quality
held. No replay, no proof, no bill. That rule is in the product guide and
it's enforced in one function, `publishLever`, which refuses to turn on a
lossy lever with no gate verdict attached — not a policy we trust ourselves
to follow, a check the code makes.

The rule has a hole, and until last week we hadn't shipped the fix. Replay
needs a provider API key, because re-running a request means re-sending it.
A customer on a subscription login — Claude Code or a ChatGPT plan behind
the proxy, no raw API key anywhere — has nothing to replay against. Theo
would still notice the opportunity (a tool whose schema goes out on every
request and has never once been called), still compute what trimming its
description would save, and then just... queue it. Forever. Not wrong,
exactly. Useless.

## The one candidate safe enough to risk unproven

We didn't solve this by loosening the proof requirement. We solved it by
finding the one lever where "unproven" is a survivable word, and building a
second, narrower path to proof for exactly that case.

The candidate: a tool-description trim, scoped to tools Theo has watched go
out in the request and never once get called. Not "trim this tool because a
heuristic thinks it's unused" — trim *this specific tool*, which this
specific workload has sent N times and invoked zero times. The failure mode
if we're wrong is small and self-correcting: if the model ever does call a
trimmed tool, its full description comes back immediately, that request and
every one after. There's no quality cliff to fall off, because the thing
being removed has a zero-call track record on this exact traffic to point
at.

That's the lever we let run unproven — but not unwatched.

## A trial, not an exception

Shipped 2026-12-03 (`0de3b5e`, `793926749`): where replay isn't possible,
Theo now *offers* a live trial of the scoped trim instead of queuing it
indefinitely. He never starts it himself, at any autonomy level, including
the one that otherwise lets him auto-publish proven levers on his own. The
customer has to say yes.

Once accepted, the trial runs on new conversations and Theo watches it the
only way he can watch anything — by reading the ledger, the same
append-only record that drives billing. Each cycle he reads what's happened
on live traffic since the trial began: retry rate, failure rate, and the
lever's own recorded saving, computed the same way a billed saving is
computed. After `TRIAL_MINIMUM_REQUESTS` — 50 — requests, he judges it. Kept
only if retries and failures didn't rise against where they stood when the
trial began *and* the ledger shows a real saving; otherwise the trim comes
out and that candidate isn't offered again on this workload. If a listed
tool gets called even once mid-trial, its description is restored on the
spot and the trial ends early, marked failed, no 50-request wait required.

The sentence that made this safe to ship is the one that didn't change:
**nothing a trial saves is billed, during it or after.** The ledger bills a
lossy lever on a replay-gate verdict, full stop — a lever that survives a
live trial doesn't retroactively earn one. We built a way to find out
whether a saving is real for customers the replay gate structurally can't
reach; we did not build a way to get paid for it without a gate proof. Those
are different problems and we kept them different on purpose.

## Why this is worth a post and not just a changelog line

This is the same argument the evidence page makes about the product as a
whole, applied one level down: a verification mechanism that only works for
customers who happen to hold the right kind of credential isn't a
verification mechanism, it's a lucky subset. The honest fix wasn't to relax
what counts as proof — it was to notice that "prove it before you bill it"
and "prove it before you *run* it" are two different promises, and for this
one narrowly-scoped, cheaply-reversible lever, we could keep the first
promise with a live trial instead of a replay, while leaving the second
promise — don't get paid for an unproven claim — exactly where it was.

Everything above is in the diff: `packages/sdk-js/src/theo-agent.ts` and
`theo-policy.ts` carry the trial state machine and the
`TRIAL_MINIMUM_REQUESTS` constant; `packages/cli/src/theo.ts` carries the
`mesh theo --accept` path a customer actually uses to say yes; the sandbox
under `scripts/sandbox/` runs the whole flow end to end as a no-API-key user
would meet it, including Theo judging a trial after each measured round.
Commits `fcfd5fe`, `1a2e24d`, `ca1202b`, `0de3b5e`, and `7939267` are the
sequence if you want to read it as it was actually built, not as it reads in
hindsight.
