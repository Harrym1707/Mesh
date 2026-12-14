# A one-character slice silently glued two sentences together, and the test that happened to notice

Every number on our evidence page carries a note that says "verified at
`<commit>`." The quiet assumption behind that note is that re-running the
harness later gets you the same number back. On 2026-10-22 it didn't, and the
reason was a single wrong integer in a slice expression.

## The lever that needed the fix

A few days earlier we'd shipped a real fix for a real measured loss: our
Anthropic cache-TTL stamp (`stampAnthropicCacheTtl` in
`packages/sdk-js/src/reduce-request.ts`) was placing its `cache_control`
breakpoint on the whole system prompt, including a tail that changes every
turn — a timestamp, a step counter, whatever the agent framework injects.
Stamping a volatile tail means the cache write never pays off: the next turn's
prefix doesn't match, so you eat the 1.25×/2.0× write premium and get a cache
miss anyway. The fix split the system prompt into a stable head and a
volatile tail, and stamped only the head.

Splitting text into "the stable part" and "the rest" means slicing it, and
slicing text you didn't originally tokenize with a separator in mind is where
this kind of bug lives. The stable/tail split had been written as "everything
up to `tailText.length` characters before the end" — except the actual slice
measured `tailText.length + 1`. One extra character, trimmed off the end of
the stable head. That character was the newline that used to sit between the
stable text and the tail.

## Why nothing errored

Anthropic concatenates adjacent system-prompt text blocks with no inserted
separator — that's the provider's behavior, not ours, and it's exactly why
you're supposed to control your own boundaries. Drop the newline on our side
and the two blocks read to the model as one glued word: `...end of stable
textTail starts here` instead of `...end of stable text\nTail starts here`.
Nothing in the request shape changes — same number of blocks, same byte count
modulo one character, same JSON schema. An API call with this bug in it
succeeds. The response comes back. The invoice looks normal. The only thing
that's wrong is that every multi-turn Anthropic request using `cacheTtl` was
quietly asking the model a very slightly different question than the one the
customer's code wrote.

The thing that caught it wasn't a human reading a diff. It was `arm L` in
`evals/run-agent-ab.ts` — the eval that reproduces our published "sparse
interactive" number — hard-crashing with `TTL stamp changed model-visible
content at task 0 turn 0; the stamp must be metadata-only.` That assertion
exists for exactly one reason: a cache-placement stamp is supposed to change
*where* the provider caches a prompt, never *what* the model reads. We'd
written that guard before this bug existed, aimed at a different failure mode,
and it happened to be general enough to catch this one too.

It almost didn't. The fix that introduced the bug (commit `ab210c1`, "cache
stamp can no longer lose money on a volatile prefix") never touched
`run-agent-ab.ts`. Its own metadata-only check,
`withoutStampArtifacts`, had been written for the single-block system-prompt
shape and had never been updated to understand the new two-block
stable/volatile split — so for a while, the one test built to catch this class
of bug couldn't see the new shape at all. What actually caught it was that
arm L's nightly re-run happened to still be exercised on the old code path
until the night it finally hit the new one, days after the bug shipped.

## What moved, and what we did about the gap it exposed

The fix was one character: slice `tailText.length`, not `tailText.length + 1`.
Three published numbers moved on honest remeasurement, because they'd been
silently wrong since `ab210c1` shipped: the pure cache-only comparison
(37.6% → 37.9%), the full-stack-vs-raw comparison (57.1% → 57.3%), and the
sparse-interactive band that `arm L` exists to measure (34.0% → 34.3%, and
for the days in between, not reproducible at all — not drifted, broken).

We don't think the interesting lesson here is "we had a bug," everyone does.
It's that the test which caught it was general-purpose — built for an
unrelated earlier failure mode — and the test which should have caught it
immediately (the metadata-only diff check in the same eval file) had quietly
stopped covering the current request shape, with nothing flagging that gap
until the bug it was supposed to prevent actually happened. We've since made
a habit of asking, whenever a lever changes *how* a request is shaped, whether
its own eval's content-equality check still understands the new shape — not
just whether the eval still passes. A check that can silently stop checking
is worse than no check, because it looks the same as one that's working.

If you want to see the guard itself: `withoutStampArtifacts` is in
`evals/run-agent-ab.ts`, and `stampAnthropicCacheTtl` is in
`packages/sdk-js/src/reduce-request.ts`. The full account, written the night
it happened, is `docs/rnd/2026-10-22-NOTES.md` in this repo — nothing above
is cleaned up from what we wrote for ourselves at the time.
