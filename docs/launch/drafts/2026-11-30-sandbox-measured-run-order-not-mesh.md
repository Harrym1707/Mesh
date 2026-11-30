# Our new agent benchmark was measuring run order, not MESH

On 2026-11-29 we shipped the sandbox loop — a harness that runs the same six
graded tasks (a coding fix, doc Q&A, support chat, a tool-heavy agent, batch
classification, and an already-lean control) through Claude Code on three
paths — direct to Anthropic, a plain pass-through proxy, and MESH — twice back
to back, and appends one row per run so a real effect shows up as samples
accumulate instead of being argued over from a single comparison. `real-bill`,
our older tool, measures one request once; one comparison is noise, because
Claude Code behaves differently behind any proxy and an agent takes a
different number of turns on different runs of the "same" task.

Less than an hour after that shipped, we reverted the report's numbers. Here's
what was wrong with them, because the bug is the interesting part.

## Three ways to fool yourself in one harness

We'd started capturing exactly what Claude Code sends on the wire before
trusting any number out of the new loop — a habit from getting burned before
(see the 2026-11-02 cache-TTL post). That capture caught three separate
problems, all pushing in the same direction: making MESH look better or worse
than it actually was, depending on which path happened to run first.

**1. Double-counted resumed calls.** The runner used `--resume` to continue a
multi-step task across turns. A resumed call's usage field reports the
*session's running total*, not just that call's new tokens — so a four-step
task had its first step's token count added in four times. Fixed by having
the runner track what the session had already reported and subtract it.

**2. A token reminder that leaked across paths.** Claude Code 2.1.330 prepends
a 27-token `<total_tokens>` reminder to the request body when it's talking to
Anthropic directly and *not* behind a proxy — and it decides whether to add
that reminder from state its previous session saved locally. So the first
session run after switching from, say, the `mesh` path to `direct` would send
bytes shaped like the *other* path, miss the cache that path's other runs
were hitting, and look artificially expensive. We added one throwaway call at
every path change to absorb that miss before measuring (`--no-token-reminder`
pins the reminder off everywhere instead, for anyone who'd rather not pay for
the settling call).

**3. Shared cache across the thing being compared.** All three paths were
sending requests with identical content ahead of the task's own text — the
system prompt, the tool definitions — which means they were all reading and
writing the *same* provider-side cache entry. Whichever path happened to run
first on a given prefix paid the expensive cache write (roughly 20× a cache
read, under Anthropic's pricing); every path that ran after it for the rest of
the round got a free ride off that first path's write. The comparison was
measuring run order, not MESH. We now tag the head of each path's content
with a path-and-round marker, so no path can ever read a cache entry another
path wrote.

None of these bugs were visible from the outside — the report still printed a
number, it always does. They only showed up because we went and read the
actual request bytes instead of trusting the harness's own accounting of
itself, which is exactly the step we added after the cache-TTL miss.

## What the report does now

Fixed, the report separates what it can and can't claim. Each line is the
median of paired differences within a round, with its interquartile range,
and it says `noise` out loud when that range straddles zero instead of
printing a number anyway. It flags any workload where MESH's pass rate drops
versus a direct call — a quality regression is a failure no matter what it
saved. And where a pair's cache state genuinely differs between the two runs
being compared — one side wrote what the other read — that pair is set aside
and counted separately rather than averaged into the headline figure, because
at a 20:1 write-to-read cost ratio one lucky (or unlucky) cache hit can swamp
every other effect in the round.

We haven't published a sandbox number yet and won't until it's run enough
rounds to stop being "noise" on its own report. The point of writing this up
now, before we have a headline figure, is the same reason the evidence page
exists at all: every number we eventually publish from this harness should
survive someone else reading `scripts/sandbox/report.ts` and the commit that
fixed it, not just reading our conclusion. The bands already on the site
(37.9% multi-turn cache-only, 57.7% net async, 18.2% on the latest live
export) came from a harness that's been through this same kind of
falsification pass before shipping — this is that process working on the
newest tool, not a one-off.

Commits, if you want the diffs: `e215ebc` (the sandbox loop, as shipped),
`87d3b2c` (the three fixes above, with the wire captures that found them),
and `072488c` (a fourth, smaller one — the harness was testing against
whatever policy happened to be in this machine's `~/.mesh`, not a fresh
install's default, which is what a prospective customer would actually get).
`scripts/sandbox/README.md` has the full methodology if you want to run it
against your own traffic shapes.
